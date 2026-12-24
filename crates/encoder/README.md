# H.264 no Windows

O pipeline do RdCast ordena os adaptadores DXGI por memória dedicada. Para cada adaptador compatível, tenta o SDK do fabricante com texturas NV12 do mesmo dispositivo Direct3D 11. AMD usa AMF, NVIDIA usa NVENC e Intel usa Quick Sync pelo dispatcher oneVPL. A escolha acontece ao iniciar uma transmissão. Não há processo externo de codificação.

Se os SDKs falharem, o modo automático tenta os encoders de hardware do Media Foundation e por último o encoder de software do Windows. Essa opção pode aumentar o uso de CPU. A preferência explícita por hardware exclui o software. A captura ainda requer Windows Graphics Capture, Direct3D 11 e um driver funcional.

O primeiro quadro precisa conter SPS, PPS e IDR em Annex B. Se a saída parar por três segundos, o pipeline tenta outro candidato sem encerrar o transporte. O limite mede a ausência de saída entre chamadas do driver. Ele não interrompe uma chamada bloqueada dentro do driver. A validação local dos cabeçalhos não substitui o teste de decodificação no navegador.

## Compilação x64

Em PowerShell 7 com Git, CMake, Visual Studio com ferramentas C++ e Rust MSVC, execute na raiz do projeto e na mesma sessão:

```powershell
./tools/video-sdk.ps1
cargo build --locked --release -p vellcast-desktop
cargo test --locked --release -p vellcast-encoder
```

O script fixa as revisões dos três SDKs e define `RDCAST_VIDEO_SDK`. Sem essa variável a compilação usa apenas Media Foundation. O workflow RdCast Windows executa o script antes do build. As bibliotecas de AMD e NVIDIA são carregadas do sistema durante a transmissão. O dispatcher Intel é vinculado estaticamente. Os avisos dos SDKs ficam em `infrastructure/licenses/video-sdk.txt`.

## Validação em máquina com GPU

```powershell
cargo test --locked --release -p vellcast-encoder --test windows_encoder driver_emits_decodable_idrs_at_1080p60 -- --ignored --nocapture
```

O teste usa o adaptador padrão, envia 60 quadros sintéticos e exige um segundo IDR sob demanda. Em PCs híbridos, confira também o log da transmissão real. A linha `testando saída H.264` registra o candidato e `primeiro IDR H.264 com SPS/PPS` confirma o primeiro quadro. Verifique no navegador se um espectador que entra depois recebe imagem e áudio.
