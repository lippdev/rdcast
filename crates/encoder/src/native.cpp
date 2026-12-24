// Synchronous, low-delay H.264 sessions. Exactly one outstanding D3D11 texture.
// No driver DLL is loaded before a stream starts.
#define NOMINMAX
#include <windows.h>
#include <d3d11.h>
#include <wrl/client.h>
#include <cstdint>
#include <cstring>
#include <memory>
#include "core/Factory.h"
#include "core/Buffer.h"
#include "core/Context.h"
#include "components/VideoEncoderVCE.h"
#include <ffnvcodec/nvEncodeAPI.h>
#include <vpl/mfxdispatcher.h>
#include <vpl/mfxvideo.h>
#include <vpl/mfxmemory.h>

using Microsoft::WRL::ComPtr;
struct Module {
    HMODULE dll;
    explicit Module(const wchar_t *name): dll(LoadLibraryExW(name, nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32)) {}
    ~Module() { if (dll) FreeLibrary(dll); }
    template<class F> F proc(const char *name) {
        return dll ? reinterpret_cast<F>(GetProcAddress(dll, name)) : nullptr;
    }
};
struct Config { uint32_t w, h, fps, bps, gop; };
struct Session {
    virtual ~Session() = default;
    virtual bool start(ID3D11Device*, Config) = 0;
    virtual int encode(ID3D11Texture2D*, int64_t, bool, uint8_t*, uint32_t) = 0;
    virtual bool bitrate(uint32_t) = 0;
};

struct Amd final: Session {
    Module module{AMF_DLL_NAME};
    amf::AMFContextPtr ctx;
    amf::AMFComponentPtr enc;
    int64_t duration = 0;
    ~Amd() override {
        if (enc) enc->Terminate();
        if (ctx) ctx->Terminate();
    }
    bool bitrate(uint32_t bps) override {
        return enc->SetProperty(AMF_VIDEO_ENCODER_TARGET_BITRATE, amf_int64(bps)) == AMF_OK;
    }
    bool start(ID3D11Device *dev, Config c) override {
        auto init = module.proc<AMFInit_Fn>(AMF_INIT_FUNCTION_NAME);
        amf::AMFFactory *factory = nullptr;
        if (!init || init(AMF_MAKE_FULL_VERSION(1,4,26,0), &factory) != AMF_OK ||
            factory->CreateContext(&ctx) != AMF_OK || ctx->InitDX11(dev) != AMF_OK ||
            factory->CreateComponent(ctx, AMFVideoEncoderVCE_AVC, &enc) != AMF_OK) return false;
        duration = 10000000 / c.fps;
        if (enc->SetProperty(AMF_VIDEO_ENCODER_USAGE, amf_int64(AMF_VIDEO_ENCODER_USAGE_ULTRA_LOW_LATENCY)) != AMF_OK) return false;
        enc->SetProperty(AMF_VIDEO_ENCODER_FRAMESIZE, AMFConstructSize(c.w,c.h));
        enc->SetProperty(AMF_VIDEO_ENCODER_FRAMERATE, AMFConstructRate(c.fps,1));
        enc->SetProperty(AMF_VIDEO_ENCODER_B_PIC_PATTERN, amf_int64(0));
        enc->SetProperty(AMF_VIDEO_ENCODER_IDR_PERIOD, amf_int64(c.gop));
        enc->SetProperty(AMF_VIDEO_ENCODER_LOWLATENCY_MODE, true);
        enc->SetProperty(AMF_VIDEO_ENCODER_QUERY_TIMEOUT, amf_int64(10));
        enc->SetProperty(AMF_VIDEO_ENCODER_RATE_CONTROL_METHOD, amf_int64(AMF_VIDEO_ENCODER_RATE_CONTROL_METHOD_CBR));
        return bitrate(c.bps) && enc->Init(amf::AMF_SURFACE_NV12,c.w,c.h) == AMF_OK;
    }
    int encode(ID3D11Texture2D *tex, int64_t pts, bool key, uint8_t *dst, uint32_t cap) override {
        amf::AMFSurfacePtr surface;
        if (ctx->CreateSurfaceFromDX11Native(tex, &surface, nullptr) != AMF_OK) return -1;
        surface->SetPts(pts);
        surface->SetDuration(duration);
        if (key) {
            surface->SetProperty(AMF_VIDEO_ENCODER_FORCE_PICTURE_TYPE, amf_int64(AMF_VIDEO_ENCODER_PICTURE_TYPE_IDR));
            surface->SetProperty(AMF_VIDEO_ENCODER_INSERT_SPS,true);
            surface->SetProperty(AMF_VIDEO_ENCODER_INSERT_PPS,true);
        }
        if (enc->SubmitInput(surface) != AMF_OK) return -2;
        const auto until = GetTickCount64() + 600;
        do {
            amf::AMFDataPtr data;
            auto result = enc->QueryOutput(&data);
            if (result == AMF_OK && data) {
                amf::AMFBufferPtr buf(data);
                if (!buf || buf->GetSize() > cap) return -3;
                memcpy(dst,buf->GetNative(),buf->GetSize());
                return int(buf->GetSize());
            }
            if (result != AMF_REPEAT && result != AMF_OK) return -4;
            Sleep(1);
        } while (GetTickCount64() < until);
        return -5;
    }
};

struct Nvidia final: Session {
    Module module{L"nvEncodeAPI64.dll"};
    NV_ENCODE_API_FUNCTION_LIST api{};
    NV_ENC_INITIALIZE_PARAMS init{};
    NV_ENC_CONFIG cfg{};
    void *enc = nullptr;
    NV_ENC_OUTPUT_PTR output = nullptr;
    ~Nvidia() override {
        if (output) api.nvEncDestroyBitstreamBuffer(enc,output);
        if (enc) api.nvEncDestroyEncoder(enc);
    }
    bool bitrate(uint32_t bps) override {
        NV_ENC_RECONFIGURE_PARAMS r{};
        r.version = NV_ENC_RECONFIGURE_PARAMS_VER;
        auto next = cfg;
        next.rcParams.averageBitRate = bps;
        r.reInitEncodeParams = init;
        r.reInitEncodeParams.encodeConfig = &next;
        if (api.nvEncReconfigureEncoder(enc,&r) != NV_ENC_SUCCESS) return false;
        cfg = next;
        return true;
    }
    bool start(ID3D11Device *dev, Config c) override {
        auto create = module.proc<decltype(&NvEncodeAPICreateInstance)>("NvEncodeAPICreateInstance");
        api.version = NV_ENCODE_API_FUNCTION_LIST_VER;
        if (!create || create(&api)) return false;
        NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS open{};
        open.version = NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS_VER;
        open.apiVersion = NVENCAPI_VERSION;
        open.deviceType = NV_ENC_DEVICE_TYPE_DIRECTX;
        open.device = dev;
        if (api.nvEncOpenEncodeSessionEx(&open,&enc)) return false;
        init.version = NV_ENC_INITIALIZE_PARAMS_VER;
        init.encodeGUID = NV_ENC_CODEC_H264_GUID;
        init.presetGUID = NV_ENC_PRESET_P3_GUID;
        init.tuningInfo = NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY;
        init.encodeWidth = init.darWidth = c.w;
        init.encodeHeight = init.darHeight = c.h;
        init.frameRateNum = c.fps;
        init.frameRateDen = init.enablePTD = 1;
        NV_ENC_PRESET_CONFIG preset{};
        preset.version = NV_ENC_PRESET_CONFIG_VER;
        preset.presetCfg.version = NV_ENC_CONFIG_VER;
        if (api.nvEncGetEncodePresetConfigEx(enc,init.encodeGUID,init.presetGUID,init.tuningInfo,&preset)) return false;
        cfg = preset.presetCfg;
        cfg.version = NV_ENC_CONFIG_VER;
        cfg.frameIntervalP = 1;
        cfg.gopLength = c.gop;
        cfg.encodeCodecConfig.h264Config.idrPeriod = c.gop;
        cfg.encodeCodecConfig.h264Config.repeatSPSPPS = 1;
        cfg.rcParams.rateControlMode = NV_ENC_PARAMS_RC_CBR;
        cfg.rcParams.averageBitRate = c.bps;
        cfg.rcParams.enableLookahead = 0;
        cfg.rcParams.zeroReorderDelay = 1;
        init.encodeConfig = &cfg;
        if (api.nvEncInitializeEncoder(enc,&init)) return false;
        NV_ENC_CREATE_BITSTREAM_BUFFER b{};
        b.version = NV_ENC_CREATE_BITSTREAM_BUFFER_VER;
        if (api.nvEncCreateBitstreamBuffer(enc,&b)) return false;
        output = b.bitstreamBuffer;
        return true;
    }
    int encode(ID3D11Texture2D *tex, int64_t pts, bool key, uint8_t *dst, uint32_t cap) override {
        NV_ENC_REGISTER_RESOURCE reg{};
        reg.version = NV_ENC_REGISTER_RESOURCE_VER;
        reg.resourceType = NV_ENC_INPUT_RESOURCE_TYPE_DIRECTX;
        reg.resourceToRegister = tex;
        reg.width = init.encodeWidth;
        reg.height = init.encodeHeight;
        reg.bufferFormat = NV_ENC_BUFFER_FORMAT_NV12;
        if (api.nvEncRegisterResource(enc,&reg)) return -1;
        NV_ENC_MAP_INPUT_RESOURCE map{};
        map.version = NV_ENC_MAP_INPUT_RESOURCE_VER;
        map.registeredResource = reg.registeredResource;
        int result = -2;
        if (!api.nvEncMapInputResource(enc,&map)) {
            NV_ENC_PIC_PARAMS pic{};
            pic.version = NV_ENC_PIC_PARAMS_VER;
            pic.inputBuffer = map.mappedResource;
            pic.bufferFmt = map.mappedBufferFmt;
            pic.inputWidth = reg.width;
            pic.inputHeight = reg.height;
            pic.pictureStruct = NV_ENC_PIC_STRUCT_FRAME;
            pic.inputTimeStamp = pts;
            pic.outputBitstream = output;
            if (key) pic.encodePicFlags = NV_ENC_PIC_FLAG_FORCEIDR | NV_ENC_PIC_FLAG_OUTPUT_SPSPPS;
            NV_ENC_LOCK_BITSTREAM lock{};
            lock.version = NV_ENC_LOCK_BITSTREAM_VER;
            lock.outputBitstream = output;
            if (!api.nvEncEncodePicture(enc,&pic) && !api.nvEncLockBitstream(enc,&lock)) {
                if (lock.bitstreamSizeInBytes <= cap) {
                    result = int(lock.bitstreamSizeInBytes);
                    memcpy(dst,lock.bitstreamBufferPtr,result);
                }
                api.nvEncUnlockBitstream(enc,output);
            }
            api.nvEncUnmapInputResource(enc,map.mappedResource);
        }
        api.nvEncUnregisterResource(enc,reg.registeredResource);
        return result;
    }
};

struct Intel final: Session {
    mfxLoader loader = nullptr;
    mfxSession session = nullptr;
    mfxVideoParam p{};
    ComPtr<ID3D11DeviceContext> context;
    ~Intel() override {
        if (session) {
            MFXVideoENCODE_Close(session);
            MFXClose(session);
        }
        if (loader) MFXUnload(loader);
    }
    bool bitrate(uint32_t bps) override {
        auto next = p;
        next.mfx.TargetKbps = next.mfx.MaxKbps = mfxU16(bps / 1000);
        if (MFXVideoENCODE_Reset(session,&next) < 0) return false;
        p = next;
        return true;
    }
    bool filter(const char *key, mfxU32 value) {
        auto cfg = MFXCreateConfig(loader);
        mfxVariant v{};
        v.Type = MFX_VARIANT_TYPE_U32;
        v.Data.U32 = value;
        return cfg && MFXSetConfigFilterProperty(cfg,reinterpret_cast<const mfxU8*>(key),v) == MFX_ERR_NONE;
    }
    bool start(ID3D11Device *dev, Config c) override {
        loader = MFXLoad();
        if (!loader || !filter("mfxImplDescription.Impl", MFX_IMPL_TYPE_HARDWARE) ||
            !filter("mfxImplDescription.AccelerationMode", MFX_ACCEL_MODE_VIA_D3D11) ||
            !filter("mfxImplDescription.ApiVersion.Version", 2u << 16)) return false;
        p.AsyncDepth = 1;
        p.IOPattern = MFX_IOPATTERN_IN_VIDEO_MEMORY;
        auto &m = p.mfx;
        m.CodecId = MFX_CODEC_AVC;
        m.TargetUsage = MFX_TARGETUSAGE_BALANCED;
        m.RateControlMethod = MFX_RATECONTROL_CBR;
        m.TargetKbps = m.MaxKbps = mfxU16(c.bps / 1000);
        m.GopRefDist = 1;
        m.GopPicSize = mfxU16(c.gop);
        m.IdrInterval = 0;
        auto &f = m.FrameInfo;
        f.FourCC = MFX_FOURCC_NV12;
        f.ChromaFormat = MFX_CHROMAFORMAT_YUV420;
        f.PicStruct = MFX_PICSTRUCT_PROGRESSIVE;
        f.Width = mfxU16((c.w+15)&~15u);
        f.Height = mfxU16((c.h+15)&~15u);
        f.CropW = mfxU16(c.w);
        f.CropH = mfxU16(c.h);
        f.FrameRateExtN = c.fps;
        f.FrameRateExtD = 1;
        dev->GetImmediateContext(&context);
        for (mfxU32 i = 0; i < 8; ++i) {
            if (MFXCreateSession(loader,i,&session) != MFX_ERR_NONE) break;
            if (MFXVideoCORE_SetHandle(session,MFX_HANDLE_D3D11_DEVICE,dev) == MFX_ERR_NONE &&
                MFXVideoENCODE_Init(session,&p) >= 0) return true;
            MFXClose(session);
            session = nullptr;
        }
        return false;
    }
    int encode(ID3D11Texture2D *tex, int64_t pts, bool key, uint8_t *dst, uint32_t cap) override {
        mfxFrameSurface1 *s = nullptr;
        if (MFXMemory_GetSurfaceForEncode(session,&s) != MFX_ERR_NONE || !s) return -1;
        mfxHDL native = nullptr;
        mfxResourceType type{};
        if (s->FrameInterface->GetNativeHandle(s,&native,&type) != MFX_ERR_NONE ||
            type != MFX_RESOURCE_DX11_TEXTURE || !native) {
            s->FrameInterface->Release(s);
            return -2;
        }
        auto texture = static_cast<ID3D11Texture2D*>(native);
        D3D11_TEXTURE2D_DESC desc{};
        texture->GetDesc(&desc);
        if (desc.ArraySize != 1 || desc.Format != DXGI_FORMAT_NV12) {
            s->FrameInterface->Release(s);
            return -3;
        }
        context->CopySubresourceRegion(texture,0,0,0,0,tex,0,nullptr);
        s->Data.TimeStamp = pts * 9 / 1000;
        mfxEncodeCtrl ctrl{};
        if (key) ctrl.FrameType = MFX_FRAMETYPE_I | MFX_FRAMETYPE_IDR | MFX_FRAMETYPE_REF;
        mfxBitstream bs{};
        bs.Data = dst;
        bs.MaxLength = cap;
        mfxSyncPoint sync = nullptr;
        auto status = MFXVideoENCODE_EncodeFrameAsync(session,&ctrl,s,&bs,&sync);
        s->FrameInterface->Release(s);
        if (status < 0 || !sync || MFXVideoCORE_SyncOperation(session,sync,600) != MFX_ERR_NONE) return -4;
        if (bs.DataOffset > cap || bs.DataLength > cap - bs.DataOffset) return -5;
        if (bs.DataOffset) memmove(dst,dst+bs.DataOffset,bs.DataLength);
        return int(bs.DataLength);
    }
};

// The Rust owner serializes calls and drops the session before releasing its device.
extern "C" Session *rd_open(ID3D11Device *dev, uint32_t vendor, Config c) noexcept {
    try {
        std::unique_ptr<Session> s;
        switch (vendor) {
        case 0x1002: s = std::make_unique<Amd>(); break;
        case 0x10de: s = std::make_unique<Nvidia>(); break;
        case 0x8086: s = std::make_unique<Intel>(); break;
        default: return nullptr;
        }
        return s->start(dev,c) ? s.release() : nullptr;
    } catch (...) { return nullptr; }
}
extern "C" void rd_close(Session *s) noexcept { delete s; }
extern "C" bool rd_bitrate(Session *s, uint32_t bps) noexcept {
    try { return s->bitrate(bps); } catch (...) { return false; }
}
extern "C" int rd_frame(Session *s, ID3D11Texture2D *tex, int64_t pts, bool key, uint8_t *dst, uint32_t cap) noexcept {
    try { return s->encode(tex,pts,key,dst,cap); } catch (...) { return -10; }
}
