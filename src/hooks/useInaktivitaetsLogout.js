import { useEffect, useRef, useState, useCallback } from 'react'

const INAKTIV_MS  = 2 * 60 * 1000   // 2 Minuten bis Logout
const WARNUNG_MS  = 30 * 1000        // Warnung 30 Sek. vorher

export function useInaktivitaetsLogout(abmelden) {
  const [warnungSichtbar, setWarnungSichtbar] = useState(false)
  const [sekunden, setSekunden] = useState(30)
  const inaktivTimer   = useRef(null)
  const warnungTimer   = useRef(null)
  const countdownTimer = useRef(null)

  const aufraeuemen = useCallback(() => {
    clearTimeout(inaktivTimer.current)
    clearTimeout(warnungTimer.current)
    clearInterval(countdownTimer.current)
  }, [])

  const starteTimer = useCallback(() => {
    aufraeuemen()
    setWarnungSichtbar(false)

    warnungTimer.current = setTimeout(() => {
      setWarnungSichtbar(true)
      setSekunden(WARNUNG_MS / 1000)
      countdownTimer.current = setInterval(() => {
        setSekunden(s => {
          if (s <= 1) clearInterval(countdownTimer.current)
          return s - 1
        })
      }, 1000)
    }, INAKTIV_MS - WARNUNG_MS)

    inaktivTimer.current = setTimeout(() => {
      aufraeuemen()
      abmelden()
    }, INAKTIV_MS)
  }, [abmelden, aufraeuemen])

  const verlaengern = useCallback(() => {
    starteTimer()
  }, [starteTimer])

  useEffect(() => {
    const ereignisse = ['mousemove', 'mousedown', 'keydown', 'touchstart', 'scroll', 'click']
    const handler = () => { if (!warnungSichtbar) starteTimer() }
    ereignisse.forEach(e => window.addEventListener(e, handler, { passive: true }))
    starteTimer()
    return () => {
      aufraeuemen()
      ereignisse.forEach(e => window.removeEventListener(e, handler))
    }
  }, [starteTimer, aufraeuemen, warnungSichtbar])

  return { warnungSichtbar, sekunden, verlaengern }
}
