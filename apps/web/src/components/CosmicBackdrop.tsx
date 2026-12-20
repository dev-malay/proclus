import { useEffect, useRef, type RefObject } from 'react'

// A fixed cosmic field behind the landing page. The dense swirl is painted once
// to a static canvas and only rebuilt when the composer moves, while a small
// animated layer keeps the field alive without paying for every particle.

type CosmicBackdropProps = {
  anchorRef: RefObject<HTMLElement | null>
}

type Star = {
  x: number
  y: number
  radius: number
  alpha: number
  phase: number
  speed: number
  style: number
  halo: boolean
}

type Mote = {
  angle: number
  speed: number
  scale: number
  size: number
  trail: number
  alpha: number
  cosTilt: number
  sinTilt: number
  style: number
  glow: boolean
}

type Glow = {
  x: number
  y: number
  size: number
  style: number
  alpha: number
}

type Orbit = {
  cx: number
  cy: number
  rx: number
  ry: number
}

const TAU = Math.PI * 2
const MAX_DPR = 1.5
const PIXEL_BUDGET = 3_000_000
const MIN_STARS = 320
const MAX_STARS = 1300
const STAR_AREA = 780
const DUST_TIERS = 3
const DRAW_INTERVAL = 1000 / 60 - 0.5
const ORBIT_REFRESH_MS = 350
const MOTE_BANDS = 24
const BAND_ALPHA = [0.56, 0.6, 0.64] as const
const BAND_WIDTH = [0.4, 0.55, 0.72] as const
const STATIC_MOTES = 2200
const ANIMATED_MOTES = 280
const MOBILE_MOTES = 140

const STAR_STYLES = [
  { rgb: '238,243,255', fill: 'rgb(238,243,255)' },
  { rgb: '186,214,255', fill: 'rgb(186,214,255)' },
  { rgb: '255,228,210', fill: 'rgb(255,228,210)' },
  { rgb: '150,192,255', fill: 'rgb(150,192,255)' }
] as const

const DUST_ALPHA = [0.38, 0.62, 0.88] as const
const DUST_FILLS = STAR_STYLES.flatMap((style) =>
  DUST_ALPHA.map((alpha) => `rgba(${style.rgb},${alpha})`)
)

export function CosmicBackdrop({ anchorRef }: CosmicBackdropProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const swirlRef = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const element = canvasRef.current
    const swirlElement = swirlRef.current
    if (!element || !swirlElement) return

    const drawing = element.getContext('2d')
    const swirling = swirlElement.getContext('2d')
    if (!drawing || !swirling) return

    const canvas: HTMLCanvasElement = element
    const context: CanvasRenderingContext2D = drawing
    const swirlCanvas: HTMLCanvasElement = swirlElement
    const swirlContext: CanvasRenderingContext2D = swirling

    const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
    const random = mulberry32(0x9e3779b9)
    const glowSprites = STAR_STYLES.map((style) => makeGlowSprite(style.rgb))
    let width = 0
    let height = 0
    let dpr = 1
    let dustStars: Star[][] = []
    let heroStars: Star[] = []
    let staticMotes: Mote[] = []
    let animatedMotes: Mote[] = []
    let orbit: Orbit = { cx: 0, cy: 0, rx: 0, ry: 0 }
    let swirlDirty = true
    let frame = 0
    let lastDrawAt = -1
    let lastOrbitMeasure = -1
    let pointerX = 0
    let pointerY = 0
    let targetX = 0
    let targetY = 0

    function resize() {
      const rect = canvas.getBoundingClientRect()
      width = Math.max(1, rect.width)
      height = Math.max(1, rect.height)
      const budgetDpr = Math.sqrt(PIXEL_BUDGET / (width * height))
      dpr = Math.min(
        window.devicePixelRatio || 1,
        MAX_DPR,
        Math.max(0.75, budgetDpr)
      )

      for (const target of [canvas, swirlCanvas]) {
        target.width = Math.round(width * dpr)
        target.height = Math.round(height * dpr)
      }

      context.setTransform(dpr, 0, 0, dpr, 0, 0)
      swirlContext.setTransform(dpr, 0, 0, dpr, 0, 0)
      buildField()
      swirlDirty = true
      lastOrbitMeasure = -1
      lastDrawAt = -1

      if (motion.matches) {
        measureOrbit(performance.now())
        buildSwirl()
        draw(0)
      }
    }

    function buildField() {
      const count = Math.min(
        MAX_STARS,
        Math.max(MIN_STARS, Math.round((width * height) / STAR_AREA))
      )

      dustStars = Array.from(
        { length: STAR_STYLES.length * DUST_TIERS },
        () => []
      )
      heroStars = []

      for (let index = 0; index < count; index += 1) {
        const tint = random()
        const style = starStyleIndex(tint)
        const x = random() * width
        const y = random() * height

        if (random() > 0.97) {
          heroStars.push({
            x,
            y,
            radius: 1 + random() * 1.2,
            alpha: 0.72 + random() * 0.28,
            phase: random() * TAU,
            speed: 0.0004 + random() * 0.0014,
            style,
            halo: random() > 0.25
          })
          continue
        }

        const brightness = random()
        const tier =
          brightness < 0.4 ? 0 : brightness < 0.75 ? 1 : 2

        dustStars[style * DUST_TIERS + tier]!.push({
          x,
          y,
          radius: 0.28 + random() * 0.62,
          alpha: DUST_ALPHA[tier]!,
          phase: 0,
          speed: 0,
          style,
          halo: false
        })
      }

      staticMotes = makeMotes(STATIC_MOTES, false)
      animatedMotes = makeMotes(
        width < 640 ? MOBILE_MOTES : ANIMATED_MOTES,
        true
      )
    }

    function makeMotes(count: number, animated: boolean): Mote[] {
      const list: Mote[] = []

      for (let index = 0; index < count; index += 1) {
        const dense = random() < 0.82
        const spread = random()
        const scale = dense
          ? 0.58 + Math.pow(spread, 1.1) * 0.76
          : 1.05 + random() * 0.4
        const tilt = (random() - 0.5) * 0.14
        const style = moteStyleIndex(random())

        list.push({
          angle: random() * TAU,
          speed: animated
            ? 0.00004 + (1.35 - scale) * 0.00012 + random() * 0.00006
            : 0,
          scale,
          size: 0.24 + Math.pow(random(), 2.1) * 0.62,
          trail: 0.004 + Math.pow(random(), 1.7) * (dense ? 0.045 : 0.085),
          alpha: (dense ? 0.95 : 0.65) * (0.55 + random() * 0.45),
          cosTilt: Math.cos(tilt),
          sinTilt: Math.sin(tilt),
          style,
          glow: random() > (animated ? 0.985 : 0.99)
        })
      }

      return list
    }

    function measureOrbit(now: number) {
      const rect = anchorRef.current?.getBoundingClientRect()
      const next: Orbit = rect && rect.width >= 1 && rect.height >= 1
        ? {
            cx: rect.left + rect.width / 2,
            cy: rect.top + rect.height / 2,
            rx: Math.min(rect.width * 0.72, width * 0.52),
            ry: Math.max(rect.width * 0.21, 112)
          }
        : {
            cx: width / 2,
            cy: height * 0.52,
            rx: Math.min(width * 0.4, 455),
            ry: Math.max(Math.min(width * 0.16, 148), 110)
          }

      if (orbitChanged(orbit, next)) swirlDirty = true
      orbit = next
      lastOrbitMeasure = now
    }

    function buildSwirl() {
      swirlContext.setTransform(dpr, 0, 0, dpr, 0, 0)
      swirlContext.clearRect(0, 0, width, height)
      renderMotes(swirlContext, staticMotes, 0, orbit, false)
      swirlDirty = false
    }

    function drawStars(time: number) {
      context.save()
      context.globalCompositeOperation = 'lighter'

      for (let index = 0; index < dustStars.length; index += 1) {
        const bucket = dustStars[index]
        if (!bucket || bucket.length === 0) continue

        context.fillStyle = DUST_FILLS[index]!
        context.beginPath()

        for (const star of bucket) {
          const drift = star.radius * 5
          const x = star.x + pointerX * drift
          const y = star.y + pointerY * drift
          context.moveTo(x + star.radius, y)
          context.arc(x, y, star.radius, 0, TAU)
        }

        context.fill()
      }

      for (const star of heroStars) {
        const styleIndex = star.style
        const style = STAR_STYLES[styleIndex]!
        const twinkle = 0.72 + 0.28 * Math.sin(time * star.speed + star.phase)
        const alpha = Math.min(1, star.alpha * twinkle)
        const drift = star.radius * 5
        const x = star.x + pointerX * drift
        const y = star.y + pointerY * drift

        if (star.halo) {
          const size = star.radius * 9
          context.globalAlpha = Math.min(1, alpha * 0.5)
          context.drawImage(
            glowSprites[styleIndex]!,
            x - size / 2,
            y - size / 2,
            size,
            size
          )
        }

        context.globalAlpha = alpha
        context.fillStyle = style.fill
        context.beginPath()
        context.arc(x, y, star.radius, 0, TAU)
        context.fill()

        if (star.halo && star.radius > 1.6 && twinkle > 0.9) {
          const flare = (star.radius - 1.4) * 4.5
          context.globalAlpha = 0.4 * alpha
          context.strokeStyle = style.fill
          context.lineWidth = 0.6
          context.beginPath()
          context.moveTo(x - flare, y)
          context.lineTo(x + flare, y)
          context.moveTo(x, y - flare)
          context.lineTo(x, y + flare)
          context.stroke()
        }
      }

      context.globalAlpha = 1
      context.restore()
    }

    function renderMotes(
      target: CanvasRenderingContext2D,
      list: Mote[],
      time: number,
      baseOrbit: Orbit,
      animated: boolean
    ) {
      if (list.length === 0) return

      const centerX = baseOrbit.cx + (animated ? pointerX * 12 : 0)
      const centerY = baseOrbit.cy + (animated ? pointerY * 9 : 0)
      const paths = Array.from({ length: MOTE_BANDS }, () => new Path2D())
      const glows: Glow[] = []

      for (const mote of list) {
        const angle = mote.angle + (animated ? time * mote.speed : 0)
        const sin = Math.sin(angle)
        const cos = Math.cos(angle)
        const radiusX = baseOrbit.rx * mote.scale
        const radiusY = baseOrbit.ry * mote.scale
        const cosT = mote.cosTilt
        const sinT = mote.sinTilt

        const x = centerX + cos * radiusX * cosT - sin * radiusY * sinT
        const y = centerY + cos * radiusX * sinT + sin * radiusY * cosT
        const px = x + (sin * radiusX * cosT + cos * radiusY * sinT) * mote.trail
        const py = y + (sin * radiusX * sinT - cos * radiusY * cosT) * mote.trail
        const depth = (sin + 1) / 2
        const band = depth < 0.34 ? 0 : depth < 0.68 ? 1 : 2
        const tier = mote.alpha > 0.72 ? 1 : 0
        const path = paths[(mote.style * 3 + band) * 2 + tier]!
        const radius = Math.max(0.28, mote.size * (0.24 + depth * 0.26))

        path.moveTo(x + radius, y)
        path.arc(x, y, radius, 0, TAU)
        path.moveTo(px, py)
        path.lineTo(x, y)

        if (mote.glow && band === 2) {
          glows.push({
            x,
            y,
            size: mote.size * 12,
            style: mote.style,
            alpha: Math.min(0.35, 0.14 + depth * 0.2)
          })
        }
      }

      target.save()
      target.globalCompositeOperation = 'lighter'
      target.lineCap = 'round'

      for (let style = 0; style < STAR_STYLES.length; style += 1) {
        target.strokeStyle = STAR_STYLES[style]!.fill
        target.fillStyle = STAR_STYLES[style]!.fill

        for (let band = 0; band < 3; band += 1) {
          for (let tier = 0; tier < 2; tier += 1) {
            const path = paths[(style * 3 + band) * 2 + tier]!
            target.globalAlpha = BAND_ALPHA[band]! * (tier === 1 ? 1 : 0.58)
            target.lineWidth = BAND_WIDTH[band]! * (tier === 1 ? 1 : 0.8)
            target.stroke(path)
            target.fill(path)
          }
        }
      }

      for (const glow of glows) {
        target.globalAlpha = glow.alpha
        target.drawImage(
          glowSprites[glow.style]!,
          glow.x - glow.size / 2,
          glow.y - glow.size / 2,
          glow.size,
          glow.size
        )
      }

      target.globalAlpha = 1
      target.restore()
    }

    function draw(time: number) {
      pointerX += (targetX - pointerX) * 0.04
      pointerY += (targetY - pointerY) * 0.04

      if (
        lastOrbitMeasure < 0 ||
        time - lastOrbitMeasure > ORBIT_REFRESH_MS
      ) {
        measureOrbit(time)
      }

      if (swirlDirty) buildSwirl()

      context.clearRect(0, 0, width, height)
      drawStars(time)
      renderMotes(context, animatedMotes, time, orbit, true)
    }

    function loop(now: number) {
      frame = requestAnimationFrame(loop)

      if (lastDrawAt < 0) lastDrawAt = now
      const interval = now - lastDrawAt
      if (interval < DRAW_INTERVAL) return
      lastDrawAt = now - (interval % DRAW_INTERVAL)

      draw(now)
    }

    function onPointerMove(event: PointerEvent) {
      targetX = event.clientX / width - 0.5
      targetY = event.clientY / height - 0.5
    }

    function onVisibility() {
      if (document.hidden) {
        cancelAnimationFrame(frame)
        frame = 0
        return
      }

      if (!motion.matches && frame === 0) {
        lastDrawAt = -1
        lastOrbitMeasure = -1
        frame = requestAnimationFrame(loop)
      }
    }

    function onMotionChange() {
      cancelAnimationFrame(frame)
      frame = 0
      lastDrawAt = -1
      lastOrbitMeasure = -1
      swirlDirty = true

      if (motion.matches) {
        measureOrbit(performance.now())
        buildSwirl()
        draw(0)
      } else {
        frame = requestAnimationFrame(loop)
      }
    }

    resize()
    if (!motion.matches) frame = requestAnimationFrame(loop)

    const settleTimer = window.setTimeout(() => {
      lastOrbitMeasure = -1
      if (motion.matches) {
        measureOrbit(performance.now())
        buildSwirl()
        draw(0)
      }
    }, 700)

    window.addEventListener('resize', resize)
    window.addEventListener('pointermove', onPointerMove, { passive: true })
    document.addEventListener('visibilitychange', onVisibility)
    motion.addEventListener('change', onMotionChange)

    return () => {
      cancelAnimationFrame(frame)
      window.clearTimeout(settleTimer)
      window.removeEventListener('resize', resize)
      window.removeEventListener('pointermove', onPointerMove)
      document.removeEventListener('visibilitychange', onVisibility)
      motion.removeEventListener('change', onMotionChange)
    }
  }, [anchorRef])

  return (
    <div
      aria-hidden
      className="pointer-events-none fixed inset-0 z-0 overflow-hidden bg-black"
    >
      <div className="cosmic-nebula absolute inset-0" />
      <canvas ref={swirlRef} className="absolute inset-0 size-full" />
      <canvas ref={canvasRef} className="absolute inset-0 size-full" />
    </div>
  )
}

function orbitChanged(a: Orbit, b: Orbit) {
  return (
    Math.abs(a.cx - b.cx) > 2 ||
    Math.abs(a.cy - b.cy) > 2 ||
    Math.abs(a.rx - b.rx) > 3 ||
    Math.abs(a.ry - b.ry) > 3
  )
}

function makeGlowSprite(rgb: string) {
  const sprite = document.createElement('canvas')
  sprite.width = 64
  sprite.height = 64
  const spriteContext = sprite.getContext('2d')

  if (spriteContext) {
    const gradient = spriteContext.createRadialGradient(32, 32, 0, 32, 32, 32)
    gradient.addColorStop(0, `rgba(${rgb},1)`)
    gradient.addColorStop(0.18, `rgba(${rgb},0.6)`)
    gradient.addColorStop(0.42, `rgba(${rgb},0.18)`)
    gradient.addColorStop(1, `rgba(${rgb},0)`)
    spriteContext.fillStyle = gradient
    spriteContext.fillRect(0, 0, 64, 64)
  }

  return sprite
}

function starStyleIndex(tint: number): number {
  if (tint > 0.995) return 2
  if (tint < 0.03) return 3
  if (tint < 0.2) return 1
  return 0
}

function moteStyleIndex(tint: number): number {
  if (tint > 0.992) return 2
  if (tint < 0.035) return 3
  if (tint < 0.22) return 1
  return 0
}

function mulberry32(seed: number) {
  return function random() {
    seed |= 0
    seed = (seed + 0x6d2b79f5) | 0
    let value = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}
