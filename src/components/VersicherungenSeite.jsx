import { useState, useRef } from 'react'
import { Plus, X, Edit2, Shield, Heart, Car, Home, Umbrella, FileText,
         ChevronDown, ChevronUp, Trash2, Upload, ExternalLink,
         AlertTriangle, Info, Sparkles, Loader2 } from 'lucide-react'
import { hochladenDatei, oeffneDatei, loescheDatei } from '../lib/storage'
import { supabase } from '../lib/supabase'

async function analysierePolice(pfad) {
  const { data: { session } } = await supabase.auth.getSession()
  const res = await fetch(
    `https://ygcmfrwgailmjanoyozm.supabase.co/functions/v1/analysiere-police`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${session?.access_token}`,
      },
      body: JSON.stringify({ pfad }),
    }
  )
  const json = await res.json()
  if (!res.ok) throw new Error(json.error || 'Analyse fehlgeschlagen')
  return json.zusammenfassung
}

const KATEGORIEN = [
  { id: 'kranken',      label: 'Krankenversicherung',    gruppe: 'Personenversicherungen', icon: Heart,    farbe: '#2e6b52', bg: 'var(--bg-green-tint)' },
  { id: 'bu',           label: 'Berufsunfähigkeit',       gruppe: 'Personenversicherungen', icon: Shield,   farbe: '#2e6b52', bg: 'var(--bg-green-tint)' },
  { id: 'leben',        label: 'Lebensversicherung',      gruppe: 'Personenversicherungen', icon: Heart,    farbe: '#2e6b52', bg: 'var(--bg-green-tint)' },
  { id: 'unfall',       label: 'Unfallversicherung',      gruppe: 'Personenversicherungen', icon: Shield,   farbe: '#2e6b52', bg: 'var(--bg-green-tint)' },
  { id: 'haftpflicht',  label: 'Haftpflichtversicherung', gruppe: 'Sachversicherungen',     icon: Umbrella, farbe: 'var(--text-muted)', bg: 'var(--bg-warm-tint)' },
  { id: 'hausrat',      label: 'Hausratversicherung',     gruppe: 'Sachversicherungen',     icon: Home,     farbe: 'var(--text-muted)', bg: 'var(--bg-warm-tint)' },
  { id: 'kfz',          label: 'Kfz-Versicherung',        gruppe: 'Sachversicherungen',     icon: Car,      farbe: 'var(--text-muted)', bg: 'var(--bg-warm-tint)' },
  { id: 'gebaude',      label: 'Gebäudeversicherung',     gruppe: 'Sachversicherungen',     icon: Home,     farbe: 'var(--text-muted)', bg: 'var(--bg-warm-tint)' },
  { id: 'rechtsschutz', label: 'Rechtsschutzversicherung',gruppe: 'Sachversicherungen',     icon: FileText, farbe: 'var(--text-muted)', bg: 'var(--bg-warm-tint)' },
  { id: 'sonstiges',    label: 'Sonstiges',               gruppe: 'Sonstige',               icon: Shield,   farbe: 'var(--text-faint)', bg: 'var(--bg-hover)' },
]

const GRUPPEN = ['Personenversicherungen', 'Sachversicherungen', 'Sonstige']

function kategorieInfo(id) {
  return KATEGORIEN.find(k => k.id === id) || KATEGORIEN[KATEGORIEN.length - 1]
}

function jahresbeitrag(v) {
  const b = parseFloat(v.beitrag) || 0
  if (v.intervall === 'monatlich')        return b * 12
  if (v.intervall === 'halbjaehrlich')    return b * 2
  if (v.intervall === 'vierteljaehrlich') return b * 4
  return b
}

function monatsbeitrag(v) { return jahresbeitrag(v) / 12 }

// ── Optimierungshinweise ──────────────────────────────────────────────────────
const KFZ_LIMITS = { haftpflicht: 400, teilkasko: 600, vollkasko: 1200 }
const KRANKEN_LIMITS = { gkv: 900, pkv: 6000 }
const HAUSRAT_LIMIT = 250
const HAFTPFLICHT_LIMIT = 150

function ermittleHinweise(versicherungen, monatlichesEinkommen) {
  const hinweise = []
  const gesamtMonat = versicherungen.reduce((s, v) => s + monatsbeitrag(v), 0)
  const kategorien  = versicherungen.map(v => v.kategorie)

  // 1. Fehlende Haftpflicht
  if (!kategorien.includes('haftpflicht')) {
    hinweise.push({
      typ: 'rot',
      titel: 'Privathaftpflicht fehlt',
      text: 'Die Privathaftpflicht ist eine der wichtigsten Versicherungen — sie schützt dich vor existenzbedrohenden Schadensforderungen und kostet oft unter 60 € / Jahr.',
    })
  }

  // 2. Fehlende BU
  if (!kategorien.includes('bu')) {
    hinweise.push({
      typ: 'gelb',
      titel: 'Keine Berufsunfähigkeitsversicherung',
      text: 'Die BU gilt als wichtigste Absicherung für Berufstätige. Ohne sie droht im Ernstfall der finanzielle Absturz — prüfe ob du abgesichert bist.',
    })
  }

  // 3. Gesamtbelastung vs. Einkommen
  if (monatlichesEinkommen > 0) {
    const anteil = gesamtMonat / monatlichesEinkommen
    if (anteil > 0.15) {
      hinweise.push({
        typ: 'rot',
        titel: 'Versicherungskosten sehr hoch',
        text: `Deine Versicherungen kosten ${(anteil * 100).toFixed(0)} % deines monatlichen Einkommens. Empfohlen sind max. 10–12 %. Prüfe ob alle Policen wirklich notwendig sind.`,
      })
    } else if (anteil > 0.10) {
      hinweise.push({
        typ: 'gelb',
        titel: 'Versicherungskosten leicht erhöht',
        text: `Deine Versicherungen kosten ${(anteil * 100).toFixed(0)} % deines Einkommens. Der empfohlene Richtwert liegt bei max. 10–12 %.`,
      })
    }
  }

  // 4. Kfz zu teuer (nach Deckungsart)
  versicherungen.filter(v => v.kategorie === 'kfz').forEach(v => {
    const limit = KFZ_LIMITS[v.deckungsart] || KFZ_LIMITS.vollkasko
    const deckLabel = v.deckungsart === 'haftpflicht' ? 'Haftpflicht'
      : v.deckungsart === 'teilkasko' ? 'Teilkasko' : 'Vollkasko'
    if (jahresbeitrag(v) > limit) {
      hinweise.push({
        typ: 'gelb',
        titel: `Kfz (${deckLabel}) möglicherweise zu teuer`,
        text: `Dein Kfz-Beitrag liegt über dem Richtwert von ${limit.toLocaleString('de-DE')} € / Jahr für ${deckLabel}. Ein Vergleich könnte sich lohnen — Wechsler sparen oft 200–400 € im Jahr.`,
      })
    }
  })

  // 5. Krankenversicherung zu teuer
  versicherungen.filter(v => v.kategorie === 'kranken').forEach(v => {
    const limit = KRANKEN_LIMITS[v.krankenArt] || KRANKEN_LIMITS.pkv
    const artLabel = v.krankenArt === 'gkv' ? 'GKV' : 'PKV'
    if (jahresbeitrag(v) > limit) {
      hinweise.push({
        typ: 'gelb',
        titel: `Krankenversicherung (${artLabel}) überdurchschnittlich`,
        text: `Dein KV-Beitrag liegt über dem Richtwert von ${limit.toLocaleString('de-DE')} € / Jahr für ${artLabel}. Bei der PKV lohnt sich ein Tarifwechsel innerhalb des Anbieters zu prüfen.`,
      })
    }
  })

  // 6. Hausrat zu teuer
  versicherungen.filter(v => v.kategorie === 'hausrat').forEach(v => {
    if (jahresbeitrag(v) > HAUSRAT_LIMIT) {
      hinweise.push({
        typ: 'gelb',
        titel: 'Hausratversicherung möglicherweise zu teuer',
        text: `Dein Hausrat-Beitrag liegt über ${HAUSRAT_LIMIT} € / Jahr. Viele Anbieter bieten gleichwertige Leistungen günstiger an — ein Vergleich lohnt sich.`,
      })
    }
  })

  // 7. Haftpflicht zu teuer
  versicherungen.filter(v => v.kategorie === 'haftpflicht').forEach(v => {
    if (jahresbeitrag(v) > HAFTPFLICHT_LIMIT) {
      hinweise.push({
        typ: 'gelb',
        titel: 'Haftpflichtversicherung möglicherweise zu teuer',
        text: `Dein Haftpflicht-Beitrag liegt über ${HAFTPFLICHT_LIMIT} € / Jahr. Gute Tarife sind oft für unter 80 € / Jahr erhältlich.`,
      })
    }
  })

  // 8. Doppelte Kategorien
  const gezaehlt = {}
  kategorien.forEach(k => { gezaehlt[k] = (gezaehlt[k] || 0) + 1 })
  Object.entries(gezaehlt).forEach(([k, n]) => {
    if (n > 1) {
      const name = kategorieInfo(k).label
      hinweise.push({
        typ: 'gelb',
        titel: `Doppelte ${name}`,
        text: `Du hast ${n} Einträge unter "${name}". Prüfe ob beide wirklich notwendig sind oder ob eine davon gekündigt werden kann.`,
      })
    }
  })

  // 9. Fehlende Police
  const ohneDokument = versicherungen.filter(v => !v.police).length
  if (ohneDokument > 0 && versicherungen.length > 0) {
    hinweise.push({
      typ: 'info',
      titel: `${ohneDokument} Versicherung${ohneDokument > 1 ? 'en' : ''} ohne Police`,
      text: 'Lade deine Policen hoch, damit du sie im Schadensfall sofort zur Hand hast.',
    })
  }

  return hinweise
}

const HINWEIS_STYLE = {
  rot:  { bg: 'var(--hint-rot-bg)',  border: 'var(--hint-rot-border)',  icon: AlertTriangle, farbe: 'var(--hint-rot-text)',  label: 'Handeln' },
  gelb: { bg: 'var(--hint-gelb-bg)', border: 'var(--hint-gelb-border)', icon: AlertTriangle, farbe: 'var(--hint-gelb-text)', label: 'Prüfen'  },
  info: { bg: 'var(--hint-info-bg)', border: 'var(--hint-info-border)', icon: Info,          farbe: 'var(--hint-info-text)', label: 'Hinweis' },
}

const LEER = {
  name: '', anbieter: '', kategorie: 'haftpflicht', beitrag: '', intervall: 'jaehrlich',
  notizen: '', police: null, deckungsart: 'vollkasko', krankenArt: 'pkv',
}

export default function VersicherungenSeite({ versicherungen, setVersicherungen, einnahmen = [] }) {
  const [formOffen, setFormOffen]     = useState(false)
  const [editId, setEditId]           = useState(null)
  const [form, setForm]               = useState(LEER)
  const [aufgeklappt, setAufgeklappt] = useState(null)
  const [dragOver, setDragOver]       = useState(false)
  const [hochladen, setHochladen]       = useState(false)
  const [uploadFehler, setUploadFehler] = useState('')
  const [analyseLaeuft, setAnalyseLaeuft] = useState(false)
  const [analyseFehler, setAnalyseFehler] = useState({})
  const fileRef = useRef()

  const gesamtJahr  = versicherungen.reduce((s, v) => s + jahresbeitrag(v), 0)
  const gesamtMonat = gesamtJahr / 12

  const monatlichesEinkommen = einnahmen.reduce((s, e) => {
    const b = parseFloat(e.betrag) || 0
    if (e.intervall === 'jaehrlich') return s + b / 12
    if (e.intervall === 'einmalig')  return s
    return s + b
  }, 0)

  const alleHinweise = ermittleHinweise(versicherungen, monatlichesEinkommen)
  const [ausgeblendet, setAusgeblendet] = useState(new Set())
  const [hinweiseOffen, setHinweiseOffen] = useState(true)
  const hinweise = alleHinweise.filter((h, i) => !ausgeblendet.has(`${i}:${h.titel}`))

  function oeffneNeu() { setForm(LEER); setEditId(null); setFormOffen(true) }
  function oeffneEdit(v) { setForm({ ...LEER, ...v }); setEditId(v.id); setFormOffen(true) }

  async function handleDatei(file) {
    if (!file) return
    setUploadFehler(''); setHochladen(true)
    try {
      const meta = await hochladenDatei(file)
      setForm(f => ({ ...f, police: meta, zusammenfassung: null }))
    } catch (err) {
      setUploadFehler('Hochladen fehlgeschlagen: ' + (err.message || err))
    } finally {
      setHochladen(false)
    }
  }

  async function analyseStarten(pfad) {
    setAnalyseLaeuft(true)
    try {
      const zusammenfassung = await analysierePolice(pfad)
      setForm(f => ({ ...f, zusammenfassung }))
    } catch {
      // Fehler still ignorieren
    } finally {
      setAnalyseLaeuft(false)
    }
  }

  async function analyseStartenKarte(v) {
    setAnalyseLaeuft(v.id)
    setAnalyseFehler(f => ({ ...f, [v.id]: null }))
    try {
      const zusammenfassung = await analysierePolice(v.police.pfad)
      setVersicherungen(vs => vs.map(x => x.id === v.id ? { ...x, zusammenfassung } : x))
    } catch (err) {
      setAnalyseFehler(f => ({ ...f, [v.id]: err.message || 'Analyse fehlgeschlagen' }))
    } finally {
      setAnalyseLaeuft(null)
    }
  }

  async function policeEntfernen() {
    if (form.police?.pfad) await loescheDatei(form.police.pfad)
    setForm(f => ({ ...f, police: null }))
  }

  function speichern() {
    if (!form.name.trim()) return
    if (editId) {
      setVersicherungen(vs => vs.map(v => v.id === editId ? { ...form, id: editId } : v))
    } else {
      setVersicherungen(vs => [...vs, { ...form, id: Date.now().toString() }])
    }
    setFormOffen(false)
  }

  function loeschen(id) { setVersicherungen(vs => vs.filter(v => v.id !== id)); setAufgeklappt(null) }

  return (
    <div className="space-y-6 max-w-2xl">
      <div className="flex items-center justify-between">
        <div>
          <p className="text-xs text-navy-400 uppercase tracking-widest mb-1">Übersicht</p>
          <h2 className="section-title mb-0">Meine Versicherungen</h2>
        </div>
        <button onClick={oeffneNeu} className="btn-primary flex items-center gap-1.5 text-sm px-4 py-2">
          <Plus size={16} /> Hinzufügen
        </button>
      </div>

      {/* KPIs */}
      <div className="flex flex-col gap-3">
        <div className="card text-center">
          <p className="text-xs text-navy-400 uppercase tracking-widest mb-2">Versicherungen</p>
          <p className="text-2xl font-semibold text-navy-800">{versicherungen.length}</p>
        </div>
        <div className="card text-center" style={{ background: 'var(--bg-green-tint)', borderLeft: '4px solid #2e6b52', borderRadius: '12px' }}>
          <p className="text-xs text-navy-400 uppercase tracking-widest mb-2">Monatlich</p>
          <p className="text-2xl font-semibold text-navy-800">{gesamtMonat.toLocaleString('de-DE', { maximumFractionDigits: 0 })} €</p>
        </div>
        <div className="card text-center">
          <p className="text-xs text-navy-400 uppercase tracking-widest mb-2">Jährlich</p>
          <p className="text-2xl font-semibold text-navy-800">{gesamtJahr.toLocaleString('de-DE', { maximumFractionDigits: 0 })} €</p>
        </div>
      </div>

      {/* Optimierungshinweise */}
      {hinweise.length > 0 && (
        <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
          <button
            className="w-full flex items-center justify-between px-5 py-4"
            onClick={() => setHinweiseOffen(o => !o)}
          >
            <div className="flex items-center gap-2">
              <AlertTriangle size={16} style={{ color: '#c9a227' }} />
              <span className="font-semibold text-navy-700 text-sm">
                Optimierungshinweise
              </span>
              <span className="text-xs font-semibold px-2 py-0.5 rounded-full" style={{ background: 'var(--hint-gelb-bg)', color: 'var(--hint-gelb-text)' }}>
                {hinweise.length}
              </span>
            </div>
            {hinweiseOffen ? <ChevronUp size={15} className="text-navy-400" /> : <ChevronDown size={15} className="text-navy-400" />}
          </button>

          {hinweiseOffen && (
            <div className="border-t divide-y" style={{ borderColor: '#e8dece' }}>
              {hinweise.map((h, i) => {
                const s = HINWEIS_STYLE[h.typ]
                const HIcon = s.icon
                const key = `${i}:${h.titel}`
                return (
                  <div key={key} className="px-5 py-3.5 flex gap-3 items-start" style={{ background: s.bg }}>
                    <HIcon size={16} style={{ color: s.farbe, marginTop: 2, flexShrink: 0 }} />
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 mb-0.5">
                        <p className="text-sm font-semibold" style={{ color: s.farbe }}>{h.titel}</p>
                        <span className="text-xs px-2 py-0.5 rounded-full font-medium"
                          style={{ background: 'var(--bg-hover)', color: s.farbe }}>
                          {s.label}
                        </span>
                      </div>
                      <p className="text-xs leading-relaxed" style={{ color: s.farbe, opacity: 0.85 }}>{h.text}</p>
                    </div>
                    <button
                      onClick={() => setAusgeblendet(prev => new Set([...prev, key]))}
                      className="shrink-0 mt-0.5 opacity-50 hover:opacity-100 transition-opacity"
                      style={{ color: s.farbe }}
                    >
                      <X size={14} />
                    </button>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}

      {/* Liste gruppiert */}
      {versicherungen.length === 0 ? (
        <div className="card text-center py-12">
          <Shield size={32} className="text-navy-200 mx-auto mb-3" />
          <p className="text-navy-500 font-medium mb-1">Noch keine Versicherungen</p>
          <p className="text-navy-400 text-sm">Füge deine erste Versicherung hinzu.</p>
        </div>
      ) : (
        GRUPPEN.map(gruppe => {
          const items = versicherungen.filter(v => kategorieInfo(v.kategorie).gruppe === gruppe)
          if (items.length === 0) return null
          return (
            <div key={gruppe} className="space-y-2">
              <p className="text-xs font-semibold text-navy-400 uppercase tracking-widest">{gruppe}</p>
              {items.map(v => {
                const kat    = kategorieInfo(v.kategorie)
                const Icon   = kat.icon
                const offen  = aufgeklappt === v.id
                const jahrB  = jahresbeitrag(v)
                const monatB = monatsbeitrag(v)
                return (
                  <div key={v.id} className="card" style={{ padding: 0, overflow: 'hidden' }}>
                    <button className="w-full text-left px-5 py-4" onClick={() => setAufgeklappt(offen ? null : v.id)}>
                      <div className="flex items-center justify-between gap-3">
                        <div className="flex items-center gap-3 flex-1 min-w-0">
                          <div className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0" style={{ background: kat.bg }}>
                            <Icon size={17} style={{ color: kat.farbe }} />
                          </div>
                          <div className="min-w-0">
                            <p className="text-sm font-semibold text-navy-800 truncate">{v.name}</p>
                            <p className="text-xs text-navy-400 truncate">
                              {v.anbieter || kat.label}
                              {v.kategorie === 'kfz' && v.deckungsart && ` · ${v.deckungsart === 'haftpflicht' ? 'Haftpflicht' : v.deckungsart === 'teilkasko' ? 'Teilkasko' : 'Vollkasko'}`}
                              {v.kategorie === 'kranken' && v.krankenArt && ` · ${v.krankenArt === 'gkv' ? 'GKV' : 'PKV'}`}
                            </p>
                          </div>
                        </div>
                        <div className="flex items-center gap-3 shrink-0">
                          <div className="text-right">
                            <p className="text-sm font-semibold text-navy-800">{monatB.toLocaleString('de-DE', { maximumFractionDigits: 0 })} € <span className="text-xs font-normal text-navy-400">/ Mon.</span></p>
                            <p className="text-xs text-navy-400">{jahrB.toLocaleString('de-DE', { maximumFractionDigits: 0 })} € / Jahr</p>
                          </div>
                          {offen ? <ChevronUp size={15} className="text-navy-400" /> : <ChevronDown size={15} className="text-navy-400" />}
                        </div>
                      </div>
                    </button>

                    {offen && (
                      <div className="border-t px-5 py-4 space-y-3" style={{ borderColor: 'var(--border)', background: 'var(--bg-hover)' }}>
                        <div className="text-sm">
                          <p className="text-xs text-navy-400 uppercase tracking-wide mb-0.5">Beitrag</p>
                          <p className="text-navy-700 font-medium">{parseFloat(v.beitrag || 0).toLocaleString('de-DE')} € / {v.intervall}</p>
                        </div>

                        {/* Police */}
                        <div>
                          <p className="text-xs text-navy-400 uppercase tracking-wide mb-1.5">Police / Dokument</p>
                          {v.police ? (
                            <div className="flex items-center gap-2 rounded-lg px-3 py-2" style={{ background: 'var(--hint-info-bg)', border: '1px solid var(--hint-info-border)' }}>
                              <FileText size={14} style={{ color: '#2e6b52' }} />
                              <span className="text-sm text-navy-700 flex-1 truncate">{v.police.name}</span>
                              <button onClick={() => oeffneDatei(v.police.pfad)}
                                className="flex items-center gap-1 text-xs font-medium hover:underline" style={{ color: '#2e6b52' }}>
                                <ExternalLink size={12} /> Öffnen
                              </button>
                              <button onClick={async () => { if (v.police?.pfad) await loescheDatei(v.police.pfad); setVersicherungen(vs => vs.map(x => x.id === v.id ? { ...x, police: null } : x)) }}
                                className="text-navy-400 hover:text-red-500 ml-1"><X size={14} /></button>
                            </div>
                          ) : (
                            <p className="text-sm text-navy-400 italic">Kein Dokument hinterlegt</p>
                          )}
                        </div>

                        {v.notizen && (
                          <div>
                            <p className="text-xs text-navy-400 uppercase tracking-wide mb-0.5">Notizen</p>
                            <p className="text-sm text-navy-600">{v.notizen}</p>
                          </div>
                        )}
                        <div className="flex gap-2 pt-1">
                          <button onClick={() => oeffneEdit(v)}
                            className="flex items-center gap-1.5 text-xs text-navy-500 hover:text-navy-700 px-3 py-1.5 rounded-lg border border-navy-100 hover:bg-white transition-colors">
                            <Edit2 size={13} /> Bearbeiten
                          </button>
                          <button onClick={() => loeschen(v.id)}
                            className="flex items-center gap-1.5 text-xs text-red-500 hover:text-red-700 px-3 py-1.5 rounded-lg border border-red-100 hover:bg-red-50 transition-colors">
                            <Trash2 size={13} /> Löschen
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )
        })
      )}

      {versicherungen.length > 0 && (
        <button onClick={oeffneNeu}
          className="w-full py-3 rounded-xl text-sm text-navy-400 hover:text-navy-600 transition-colors"
          style={{ border: '1px dashed #d8ccb8', background: 'none' }}>
          <Plus size={15} className="inline mr-1.5" /> Weitere Versicherung hinzufügen
        </button>
      )}

      {/* Formular-Modal */}
      {formOffen && (
        <div className="fixed inset-0 z-50 flex items-end md:items-center justify-center p-4" style={{ background: 'rgba(30,20,10,0.4)' }}>
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-md max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between px-6 pt-5 pb-4 border-b" style={{ borderColor: '#e8dece' }}>
              <h3 className="font-serif text-lg font-semibold text-navy-800">
                {editId ? 'Versicherung bearbeiten' : 'Neue Versicherung'}
              </h3>
              <button onClick={() => setFormOffen(false)} className="text-navy-400 hover:text-navy-600"><X size={20} /></button>
            </div>
            <div className="px-6 py-5 space-y-4">
              <div>
                <label className="label">Bezeichnung *</label>
                <input className="input" placeholder="z. B. Meine Krankenversicherung"
                  value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} autoFocus />
              </div>
              <div>
                <label className="label">Kategorie</label>
                <select className="input" value={form.kategorie} onChange={e => setForm(f => ({ ...f, kategorie: e.target.value }))}>
                  {KATEGORIEN.map(k => <option key={k.id} value={k.id}>{k.label}</option>)}
                </select>
              </div>

              {/* Kfz: Deckungsart */}
              {form.kategorie === 'kfz' && (
                <div>
                  <label className="label">Deckungsart</label>
                  <div className="grid grid-cols-3 gap-2">
                    {[
                      { id: 'haftpflicht', label: 'Haftpflicht' },
                      { id: 'teilkasko',   label: 'Teilkasko'   },
                      { id: 'vollkasko',   label: 'Vollkasko'   },
                    ].map(d => (
                      <button key={d.id} type="button"
                        onClick={() => setForm(f => ({ ...f, deckungsart: d.id }))}
                        className="py-2 rounded-xl text-sm font-medium transition-all border"
                        style={{
                          background: form.deckungsart === d.id ? '#2e6b52' : 'var(--bg-input)',
                          color: form.deckungsart === d.id ? '#fff' : 'var(--text-body)',
                          borderColor: form.deckungsart === d.id ? '#2e6b52' : 'var(--border)',
                        }}>
                        {d.label}
                      </button>
                    ))}
                  </div>
                  <p className="text-xs text-navy-400 mt-1">
                    Richtwert: Haftpflicht &lt; 400 € · Teilkasko &lt; 600 € · Vollkasko &lt; 1.200 € / Jahr
                  </p>
                </div>
              )}

              {/* Kranken: GKV / PKV */}
              {form.kategorie === 'kranken' && (
                <div>
                  <label className="label">Art der Krankenversicherung</label>
                  <div className="grid grid-cols-2 gap-2">
                    {[
                      { id: 'gkv', label: 'Gesetzlich (GKV)' },
                      { id: 'pkv', label: 'Privat (PKV)'     },
                    ].map(d => (
                      <button key={d.id} type="button"
                        onClick={() => setForm(f => ({ ...f, krankenArt: d.id }))}
                        className="py-2 rounded-xl text-sm font-medium transition-all border"
                        style={{
                          background: form.krankenArt === d.id ? '#2e6b52' : 'var(--bg-input)',
                          color: form.krankenArt === d.id ? '#fff' : 'var(--text-body)',
                          borderColor: form.krankenArt === d.id ? '#2e6b52' : 'var(--border)',
                        }}>
                        {d.label}
                      </button>
                    ))}
                  </div>
                  <p className="text-xs text-navy-400 mt-1">
                    Richtwert: GKV &lt; 900 € · PKV &lt; 6.000 € / Jahr
                  </p>
                </div>
              )}

              <div>
                <label className="label">Anbieter</label>
                <input className="input" placeholder="z. B. Allianz, AOK, HUK…"
                  value={form.anbieter} onChange={e => setForm(f => ({ ...f, anbieter: e.target.value }))} />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="label">Beitrag (€)</label>
                  <input className="input" type="number" min="0" step="0.01" placeholder="0,00"
                    value={form.beitrag} onChange={e => setForm(f => ({ ...f, beitrag: e.target.value }))} />
                </div>
                <div>
                  <label className="label">Intervall</label>
                  <select className="input" value={form.intervall} onChange={e => setForm(f => ({ ...f, intervall: e.target.value }))}>
                    <option value="monatlich">Monatlich</option>
                    <option value="vierteljaehrlich">Vierteljährlich</option>
                    <option value="halbjaehrlich">Halbjährlich</option>
                    <option value="jaehrlich">Jährlich</option>
                  </select>
                </div>
              </div>

              {/* Monatliche Belastung Vorschau */}
              {form.beitrag && (
                <div className="rounded-xl px-4 py-3 flex items-center justify-between" style={{ background: 'var(--hint-info-bg)' }}>
                  <span className="text-sm text-navy-600">Monatliche Belastung</span>
                  <span className="text-sm font-semibold" style={{ color: '#2e6b52' }}>
                    {monatsbeitrag(form).toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €
                  </span>
                </div>
              )}

              {/* Police Upload */}
              <div>
                <label className="label">Police hochladen <span className="text-navy-400 font-normal">(PDF, optional)</span></label>
                {form.police ? (
                  <div className="space-y-2">
                    <div className="flex items-center gap-2 rounded-xl px-3 py-2.5" style={{ background: 'var(--hint-info-bg)', border: '1px solid var(--hint-info-border)' }}>
                      <FileText size={15} style={{ color: '#2e6b52' }} />
                      <span className="text-sm text-navy-700 flex-1 truncate">{form.police.name}</span>
                      <button type="button" onClick={policeEntfernen} className="text-navy-400 hover:text-red-500">
                        <X size={15} />
                      </button>
                    </div>
                  </div>
                ) : (
                  <div
                    className="rounded-xl flex flex-col items-center justify-center gap-2 py-6 cursor-pointer transition-colors"
                    style={{ border: `2px dashed ${dragOver ? '#2e6b52' : 'var(--border)'}`, background: dragOver ? 'var(--hint-info-bg)' : 'var(--bg-hover)' }}
                    onClick={() => !hochladen && fileRef.current.click()}
                    onDragOver={e => { e.preventDefault(); setDragOver(true) }}
                    onDragLeave={() => setDragOver(false)}
                    onDrop={e => { e.preventDefault(); setDragOver(false); handleDatei(e.dataTransfer.files[0]) }}
                  >
                    <Upload size={20} className="text-navy-400" />
                    <p className="text-sm text-navy-400">
                      {hochladen ? 'Wird hochgeladen…' : <>Datei hier ablegen oder <span className="text-navy-600 underline">auswählen</span></>}
                    </p>
                    <input ref={fileRef} type="file" accept=".pdf,.jpg,.jpeg,.png" className="hidden"
                      onChange={e => { handleDatei(e.target.files[0]); e.target.value = '' }} />
                  </div>
                )}
                {uploadFehler && <p className="text-xs text-red-500 mt-1">{uploadFehler}</p>}
              </div>

              <div>
                <label className="label">Notizen <span className="text-navy-400 font-normal">(optional)</span></label>
                <textarea className="input" rows={2} placeholder="Policennummer, Besonderheiten…"
                  value={form.notizen} onChange={e => setForm(f => ({ ...f, notizen: e.target.value }))} />
              </div>
            </div>
            <div className="px-6 pb-6 flex gap-2">
              <button onClick={() => setFormOffen(false)}
                className="flex-1 py-2.5 rounded-xl text-sm text-navy-500 border border-navy-100 hover:bg-navy-50 transition-colors">
                Abbrechen
              </button>
              <button onClick={speichern}
                className="flex-1 py-2.5 rounded-xl text-sm text-white font-semibold transition-colors"
                style={{ background: '#2e6b52' }}>
                {editId ? 'Speichern' : 'Hinzufügen'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
