// Logo oficial do RdCast (adesivo RDC com coroa dourada, fundo transparente).

export function BrandMark({ size = 32 }: { size?: number }) {
  return (
    <img
      src="/rdcast-logo.png"
      alt="RdCast"
      height={size}
      decoding="async"
      className="brand-logo-img"
      style={{ height: size, width: 'auto' }}
    />
  );
}
