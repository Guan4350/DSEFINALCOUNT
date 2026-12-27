import {
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';

interface ZoomableImageProps {
  src: string;
  alt: string;
  className?: string;
  onLoad?: () => void;
  onError?: () => void;
}

interface Point {
  x: number;
  y: number;
}

type Gesture =
  | { mode: 'pinch'; distance: number; scale: number }
  | { mode: 'pan'; startX: number; startY: number; baseX: number; baseY: number };

const MAX_SCALE = 4;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function distanceBetween(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/**
 * Desktop keeps the original static image. On touch devices, two-finger pinch
 * zooms the image itself (1×–4×), then one finger pans the zoomed content.
 */
export function ZoomableImage({ src, alt, className, onLoad, onError }: ZoomableImageProps) {
  const [transform, setTransform] = useState({ scale: 1, x: 0, y: 0 });
  const scaleRef = useRef(1);
  const offsetRef = useRef({ x: 0, y: 0 });
  const pointersRef = useRef(new Map<number, Point>());
  const gestureRef = useRef<Gesture | null>(null);

  const apply = () => {
    setTransform({ scale: scaleRef.current, x: offsetRef.current.x, y: offsetRef.current.y });
  };

  const reset = () => {
    scaleRef.current = 1;
    offsetRef.current = { x: 0, y: 0 };
    pointersRef.current.clear();
    gestureRef.current = null;
    setTransform({ scale: 1, x: 0, y: 0 });
  };

  useEffect(() => {
    reset();
  }, [src]);

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== 'touch') return;
    event.currentTarget.setPointerCapture(event.pointerId);
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointersRef.current.size === 2) {
      const [first, second] = Array.from(pointersRef.current.values());
      gestureRef.current = {
        mode: 'pinch',
        distance: distanceBetween(first, second),
        scale: scaleRef.current,
      };
    } else if (pointersRef.current.size === 1 && scaleRef.current > 1) {
      gestureRef.current = {
        mode: 'pan',
        startX: event.clientX,
        startY: event.clientY,
        baseX: offsetRef.current.x,
        baseY: offsetRef.current.y,
      };
    }
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== 'touch' || !pointersRef.current.has(event.pointerId)) return;
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const gesture = gestureRef.current;
    if (!gesture) return;

    if (gesture.mode === 'pinch' && pointersRef.current.size >= 2) {
      const [first, second] = Array.from(pointersRef.current.values());
      const nextScale = clamp(
        gesture.scale * (distanceBetween(first, second) / Math.max(1, gesture.distance)),
        1,
        MAX_SCALE,
      );
      scaleRef.current = nextScale;
      if (nextScale <= 1) offsetRef.current = { x: 0, y: 0 };
      apply();
      event.preventDefault();
      return;
    }

    if (gesture.mode === 'pan' && pointersRef.current.size === 1) {
      const maxX = (event.currentTarget.clientWidth * (scaleRef.current - 1)) / 2;
      const maxY = (event.currentTarget.clientHeight * (scaleRef.current - 1)) / 2;
      offsetRef.current = {
        x: clamp(gesture.baseX + event.clientX - gesture.startX, -maxX, maxX),
        y: clamp(gesture.baseY + event.clientY - gesture.startY, -maxY, maxY),
      };
      apply();
      event.preventDefault();
    }
  };

  const endPointer = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== 'touch') return;
    pointersRef.current.delete(event.pointerId);
    if (pointersRef.current.size === 0) {
      gestureRef.current = null;
      if (scaleRef.current <= 1) {
        scaleRef.current = 1;
        offsetRef.current = { x: 0, y: 0 };
        apply();
      }
      return;
    }
    if (gestureRef.current?.mode === 'pinch' && pointersRef.current.size === 1) {
      const remaining = Array.from(pointersRef.current.values())[0];
      gestureRef.current =
        scaleRef.current > 1
          ? {
              mode: 'pan',
              startX: remaining.x,
              startY: remaining.y,
              baseX: offsetRef.current.x,
              baseY: offsetRef.current.y,
            }
          : null;
    }
  };

  return (
    <div
      className="zoomable-image-frame"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endPointer}
      onPointerCancel={endPointer}
    >
      <img
        className={className}
        src={src}
        alt={alt}
        draggable={false}
        style={{
          transform: `translate3d(${transform.x}px, ${transform.y}px, 0) scale(${transform.scale})`,
        }}
        onLoad={onLoad}
        onError={onError}
      />
    </div>
  );
}
