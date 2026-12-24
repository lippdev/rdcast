// Faixa pontilhada inspirada diretamente no `ConnectionWave` do PSFlow.
// 4 fileiras de pontos 2×2 px espaçados em 5 px com crista senoidal contínua.
// Respeita `prefers-reduced-motion: reduce` (renderiza onda estática suave) e
// pausa automaticamente quando a aba fica oculta.

import { useEffect, useRef } from 'react';

export type WavePhase = 'ready' | 'connecting' | 'live';

interface SignalWaveProps {
  phase?: WavePhase;
  className?: string;
}

const DOT = 2;
const STEP = 5;
const ROWS = 4;
const HEIGHT = 17;

function phaseColor(phase: WavePhase): [number, number, number] {
  switch (phase) {
    case 'live':
      return [250, 204, 21]; // RdCast Yellow (#FACC15)
    case 'connecting':
      return [74, 222, 128]; // Verde suave (#4ADE80)
    case 'ready':
    default:
      return [250, 204, 21]; // RdCast Yellow (#FACC15)
  }
}

function phasePeriod(phase: WavePhase): number {
  return phase === 'ready' ? 3.2 : 1.25;
}

export function SignalWave({ phase = 'ready', className }: SignalWaveProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const phaseRef = useRef<WavePhase>(phase);
  const offsetRef = useRef(0);
  const startedRef = useRef(performance.now());

  useEffect(() => {
    const now = performance.now();
    const prevPeriod = phasePeriod(phaseRef.current);
    offsetRef.current = (offsetRef.current + (now - startedRef.current) / 1000 / prevPeriod) % 1;
    startedRef.current = now;
    phaseRef.current = phase;
  }, [phase]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    let reduced = media.matches;
    let raf = 0;

    const draw = (now: number) => {
      const rect = canvas.getBoundingClientRect();
      const width = Math.max(1, Math.floor(rect.width));
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const targetW = Math.floor(width * dpr);
      const targetH = Math.floor(HEIGHT * dpr);
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, HEIGHT);

      const currentPhase = phaseRef.current;
      const [r, g, b] = phaseColor(currentPhase);
      const elapsedSec = (now - startedRef.current) / 1000;
      const progress = reduced ? 0 : (offsetRef.current + elapsedSec / phasePeriod(currentPhase)) % 1;
      const angle = progress * Math.PI * 2;
      const cols = Math.floor(width / STEP);

      for (let col = 0; col < cols; col++) {
        const x = col * STEP;
        const ridge = 1.5 + 1.4 * Math.sin(x / 45 - angle);
        // Suaviza levemente as extremidades esquerda/direita para leitura orgânica.
        const edgeFade = Math.min(1, x / 28, (width - x) / 28);
        for (let row = 0; row < ROWS; row++) {
          const light = Math.max(0, 1 - Math.abs(row - ridge) / 1.45);
          const alpha = Math.min(1, (0.08 + 0.72 * light) * edgeFade);
          ctx.fillStyle = `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(3)})`;
          ctx.fillRect(x, row * STEP, DOT, DOT);
        }
      }

      if (!reduced && !document.hidden) {
        raf = requestAnimationFrame(draw);
      }
    };

    const startLoop = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(draw);
    };

    const onMotionChange = (ev: MediaQueryListEvent) => {
      reduced = ev.matches;
      startLoop();
    };
    const onVisibility = () => {
      if (!document.hidden) startLoop();
      else cancelAnimationFrame(raf);
    };
    const ro = new ResizeObserver(() => {
      if (reduced) draw(performance.now());
    });
    ro.observe(canvas);
    media.addEventListener('change', onMotionChange);
    document.addEventListener('visibilitychange', onVisibility);

    startLoop();

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      media.removeEventListener('change', onMotionChange);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  return <canvas ref={canvasRef} className={`signal-wave ${className ?? ''}`} aria-hidden="true" />;
}
