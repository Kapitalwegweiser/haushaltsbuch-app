import { useState, useRef, useMemo } from 'react'
import { useAuth } from '../context/AuthContext'
import { jsPDF } from 'jspdf'
import {
  Building2, MapPin, Maximize2, DoorOpen, Euro, Plus, ChevronLeft,
  User, Wrench, Landmark, Edit2, Trash2, Check, X, Upload, FileText,
  Calendar, AlertCircle, Home, ChevronDown, ChevronUp, Calculator, TrendingDown,
  Users, StickyNote, Download, Filter, Sparkles, Loader2, TrendingUp, Info, Receipt, AlertTriangle, Car
} from 'lucide-react'
import { supabase } from '../lib/supabase'
import JSZip from 'jszip'
import {
  ResponsiveContainer, AreaChart, Area, XAxis, YAxis,
  CartesianGrid, Tooltip, Legend
} from 'recharts'
import { hochladenDatei, oeffneDatei, loescheDatei } from '../lib/storage'

// ─── Hilfsfunktionen ──────────────────────────────────────────────────────────
function euro(n) {
  if (!n && n !== 0) return '—'
  return Number(n).toLocaleString('de-DE', { style: 'currency', currency: 'EUR' })
}

function datumDE(str) {
  if (!str) return '—'
  return new Date(str).toLocaleDateString('de-DE')
}

function istAktiv(mieter) {
  if (!mieter.mietende) return true
  return new Date(mieter.mietende) >= new Date()
}

// Liefert die aktuell gültige Kalt-/Nebenmiete unter Berücksichtigung von Staffelmieten
// bzw. nachträglichen Mieterhöhungen (mietstaffel) — der jeweils jüngste Eintrag,
// dessen Datum bereits erreicht ist, gilt; ohne Staffel zählt die Ausgangsmiete.
function aktuelleMietwerte(mieter, heute = new Date().toISOString().slice(0, 10)) {
  const staffel = (mieter.mietstaffel || [])
    .filter(s => s.datum && s.datum <= heute)
    .sort((a, b) => b.datum.localeCompare(a.datum))
  const aktuell = staffel[0]
  return {
    kaltmiete: aktuell ? +aktuell.kaltmiete || 0 : +mieter.kaltmiete || 0,
    nebenkosten: aktuell ? +aktuell.nebenkosten || 0 : +mieter.nebenkosten || 0,
    hatStaffel: (mieter.mietstaffel || []).length > 0,
  }
}

// Annuität: monatliche Rate aus Darlehensbetrag, Zinssatz%, Tilgungssatz%
function berechneAnnuitaet(betrag, zinsPct, tilgPct) {
  if (!betrag || !zinsPct) return null
  const jahresRate = (zinsPct + (tilgPct || 1)) / 100
  return (betrag * jahresRate) / 12
}

// Tilgungsplan: Restschuld-Verlauf mit und ohne Sondertilgungen (jährliche Datenpunkte)
function berechneTilgungsplan({ startRestschuld, monatlicheRate, monatszinssatz, sondertilgungen = [] }) {
  if (!startRestschuld || !monatlicheRate || monatlicheRate <= 0) return null
  if (monatlicheRate <= startRestschuld * monatszinssatz) return null // Rate deckt nicht mal Zinsen

  const sonderSortiert = [...sondertilgungen]
    .filter(s => s.datum && s.betrag > 0)
    .sort((a, b) => a.datum.localeCompare(b.datum))

  const startJahr = new Date().getFullYear()
  const startMonat = new Date().getMonth() // 0-11

  let rs = startRestschuld
  let rsOhne = startRestschuld
  let gesamtZinsen = 0
  let gesamtZinsenOhne = 0
  let laufzeit = 0
  const punkte = [{ label: String(startJahr), mitSonder: Math.round(rs), ohneSonder: Math.round(rsOhne) }]

  for (let monat = 1; monat <= 480 && (rs > 0 || rsOhne > 0); monat++) {
    const datum = new Date(startJahr, startMonat + monat, 1)
    const datumStr = datum.toISOString().slice(0, 7)

    // Sondertilgungen dieses Monats
    const sonderBetrag = sonderSortiert
      .filter(s => s.datum.slice(0, 7) === datumStr)
      .reduce((s, t) => s + t.betrag, 0)

    // MIT Sondertilgungen
    if (rs > 0) {
      const zinsen = rs * monatszinssatz
      const tilgung = Math.min(monatlicheRate - zinsen, rs)
      gesamtZinsen += zinsen
      rs = Math.max(0, rs - tilgung - sonderBetrag)
      if (rs === 0 && laufzeit === 0) laufzeit = monat
    }

    // OHNE Sondertilgungen
    if (rsOhne > 0) {
      const zinsenOhne = rsOhne * monatszinssatz
      const tilgungOhne = Math.min(monatlicheRate - zinsenOhne, rsOhne)
      gesamtZinsenOhne += zinsenOhne
      rsOhne = Math.max(0, rsOhne - tilgungOhne)
    }

    // Jährliche Datenpunkte
    if (monat % 12 === 0) {
      punkte.push({
        label: String(startJahr + monat / 12),
        mitSonder: Math.round(Math.max(0, rs)),
        ohneSonder: Math.round(Math.max(0, rsOhne)),
      })
    }
    if (rs <= 0 && rsOhne <= 0) break
  }

  return {
    punkte,
    gesamtZinsen: Math.round(gesamtZinsen),
    gesamtZinsenOhne: Math.round(gesamtZinsenOhne),
    zinsenErsparnis: Math.round(gesamtZinsenOhne - gesamtZinsen),
    laufzeit, // in Monaten bis rs=0
  }
}

// Tilgungsplan-Grafik
function TilgungsplanChart({ finanzierung }) {
  const fin = finanzierung || {}
  const sondertilgungen = fin.sondertilgungen || []
  const hatSonder = sondertilgungen.some(s => s.betrag > 0)

  const { plan, monatlicheRate, monatszinssatz } = useMemo(() => {
    let rate, zinssatz
    if (fin.modus === 'annuitaet' && fin.darlehensbetrag && fin.zinssatz) {
      rate = berechneAnnuitaet(+fin.darlehensbetrag, +fin.zinssatz, +fin.tilgungssatz)
      zinssatz = +fin.zinssatz / 100 / 12
    } else if (fin.zinsen && fin.tilgung) {
      rate = +fin.zinsen + +fin.tilgung
      // Zinssatz aus Zinsen und Restschuld schätzen
      const rs = +fin.restschuld || 0
      zinssatz = rs > 0 ? +fin.zinsen / rs : 0
    }
    const rs = +(fin.restschuld || fin.darlehensbetrag) || 0
    if (!rs || !rate) return { plan: null }
    return {
      plan: berechneTilgungsplan({ startRestschuld: rs, monatlicheRate: rate, monatszinssatz: zinssatz, sondertilgungen }),
      monatlicheRate: rate,
      monatszinssatz: zinssatz,
    }
  }, [fin, sondertilgungen])

  if (!plan) return null

  const laufzeitJahre = plan.laufzeit ? `${Math.ceil(plan.laufzeit / 12)} Jahre ${plan.laufzeit % 12 ? `${plan.laufzeit % 12} Mo.` : ''}`.trim() : '> 40 Jahre'

  const CustomTooltip = ({ active, payload, label }) => {
    if (!active || !payload?.length) return null
    return (
      <div className="bg-white border border-navy-200 rounded-xl shadow-lg p-3 text-sm min-w-[180px]">
        <p className="font-semibold text-navy-700 mb-2">{label}</p>
        {payload.map((p, i) => (
          <div key={i} className="flex justify-between gap-4" style={{ color: p.color }}>
            <span>{p.name}</span>
            <span className="font-semibold">{Number(p.value).toLocaleString('de-DE', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 })}</span>
          </div>
        ))}
      </div>
    )
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <TrendingDown size={16} className="text-brand-500" />
        <h3 className="font-semibold text-navy-700">Tilgungsplan</h3>
      </div>

      {/* KPI-Karten */}
      <div className="flex flex-col gap-3">
        <div className="card text-center">
          <p className="text-xs text-navy-400 uppercase tracking-widest mb-1">Schuldenfrei in</p>
          <p className="text-base font-bold text-navy-700">{laufzeitJahre}</p>
        </div>
        <div className="card text-center">
          <p className="text-xs text-navy-400 uppercase tracking-widest mb-1">Gesamtzinsen</p>
          <p className="text-base font-bold text-red-600">
            {Number(plan.gesamtZinsen).toLocaleString('de-DE', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 })}
          </p>
        </div>
        {hatSonder && plan.zinsenErsparnis > 0 && (
          <div className="card col-span-2 text-center" style={{ background: 'var(--hint-info-bg)', borderColor: 'var(--hint-info-border)' }}>
            <p className="text-xs text-brand-600 uppercase tracking-widest mb-1">Ersparnis durch Sondertilgungen</p>
            <p className="text-lg font-bold text-brand-600">
              − {Number(plan.zinsenErsparnis).toLocaleString('de-DE', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 })} Zinsen
            </p>
          </div>
        )}
      </div>

      {/* Grafik */}
      <div className="card">
        <ResponsiveContainer width="100%" height={260}>
          <AreaChart data={plan.punkte} margin={{ top: 8, right: 8, left: 0, bottom: 4 }}>
            <defs>
              <linearGradient id="gradOhne" x1="0" y1="0" x2="0" y2="1">
                <stop offset="5%" stopColor="#94a3b8" stopOpacity={0.25} />
                <stop offset="95%" stopColor="#94a3b8" stopOpacity={0.02} />
              </linearGradient>
              <linearGradient id="gradMit" x1="0" y1="0" x2="0" y2="1">
                <stop offset="5%" stopColor="#4a7d96" stopOpacity={0.35} />
                <stop offset="95%" stopColor="#4a7d96" stopOpacity={0.02} />
              </linearGradient>
            </defs>
            <CartesianGrid strokeDasharray="3 3" stroke="#e2eaf3" />
            <XAxis dataKey="label" tick={{ fontSize: 11 }} interval="preserveStartEnd" />
            <YAxis
              tick={{ fontSize: 11 }}
              tickFormatter={v => v >= 1000000 ? `${(v / 1000000).toFixed(1)}M` : v >= 1000 ? `${(v / 1000).toFixed(0)}k` : `${v}`}
            />
            <Tooltip content={<CustomTooltip />} />
            <Legend wrapperStyle={{ fontSize: '12px' }} />
            {hatSonder && (
              <Area
                type="monotone"
                dataKey="ohneSonder"
                name="Ohne Sondertilgungen"
                stroke="#94a3b8"
                strokeWidth={2}
                strokeDasharray="5 3"
                fill="url(#gradOhne)"
              />
            )}
            <Area
              type="monotone"
              dataKey="mitSonder"
              name={hatSonder ? 'Mit Sondertilgungen' : 'Restschuld'}
              stroke="#4a7d96"
              strokeWidth={2.5}
              fill="url(#gradMit)"
            />
          </AreaChart>
        </ResponsiveContainer>
        <p className="text-xs text-navy-400 mt-2 text-center">Restschuldentwicklung in €</p>
      </div>
    </div>
  )
}

// ─── Datumsfeld mit schnellem Jahreswechsel ───────────────────────────────────
// Normales <input type="date"> zwingt zum Durchklicken der Monate, um ins Zieljahr
// zu gelangen. Das zusätzliche Jahres-Dropdown erlaubt direktes Springen.
function KaufdatumInput({ value, onChange }) {
  const heute = new Date().getFullYear()
  const jahre = Array.from({ length: heute - 1950 + 2 }, (_, i) => heute + 1 - i)
  const aktuellesJahr = value ? value.slice(0, 4) : ''

  function jahrAendern(jahr) {
    if (!jahr) return
    const rest = value ? value.slice(4) : '-01-01'
    onChange(`${jahr}${rest}`)
  }

  return (
    <div className="flex gap-2">
      <select
        className="input"
        style={{ maxWidth: '110px' }}
        value={aktuellesJahr}
        onChange={e => jahrAendern(e.target.value)}
      >
        <option value="">Jahr…</option>
        {jahre.map(j => <option key={j} value={j}>{j}</option>)}
      </select>
      <input className="input" type="date" value={value} onChange={e => onChange(e.target.value)} />
    </div>
  )
}

// ─── Datei-Upload ─────────────────────────────────────────────────────────────
// Lädt direkt in den privaten Supabase-Storage-Bereich des Nutzers hoch, statt
// die Datei nur lokal im Browser zu halten — so bleibt sie geräteübergreifend
// abrufbar, auch nach Logout/Login oder auf einem anderen Gerät.
function DokumentUpload({ dokument, onChange, label = 'Dokument hochladen' }) {
  const ref = useRef()
  const [hochladen, setHochladen] = useState(false)
  const [fehler, setFehler] = useState('')

  async function dateiGewaehlt(file) {
    if (!file) return
    setFehler(''); setHochladen(true)
    try {
      const meta = await hochladenDatei(file)
      onChange(meta)
    } catch (err) {
      setFehler('Hochladen fehlgeschlagen: ' + (err.message || err))
    } finally {
      setHochladen(false)
    }
  }

  async function entfernen() {
    if (dokument?.pfad) await loescheDatei(dokument.pfad)
    onChange(null)
  }

  return (
    <div>
      <p className="label mb-1">{label}</p>
      {dokument ? (
        <div className="flex items-center gap-2 p-2.5 rounded-xl text-sm" style={{ background: 'var(--bg-hover)', border: '1px solid var(--border)' }}>
          <FileText size={15} className="text-brand-500 shrink-0" />
          <span className="flex-1 truncate text-navy-700 font-medium">{dokument.name}</span>
          <button
            onClick={() => oeffneDatei(dokument.pfad)}
            className="text-brand-500 hover:text-brand-600 text-xs font-medium shrink-0 mr-2"
          >Öffnen</button>
          <button onClick={entfernen} className="text-red-400 hover:text-red-600 shrink-0"><X size={14} /></button>
        </div>
      ) : (
        <button
          type="button"
          disabled={hochladen}
          onClick={() => ref.current.click()}
          className="flex items-center gap-2 px-4 py-2.5 border-2 border-dashed border-navy-200 rounded-xl text-sm text-navy-500 hover:border-brand-400 hover:text-brand-600 transition-colors w-full disabled:opacity-60"
        >
          <Upload size={15} /><span>{hochladen ? 'Wird hochgeladen…' : 'PDF oder Bild auswählen'}</span>
        </button>
      )}
      <input ref={ref} type="file" accept=".pdf,.jpg,.jpeg,.png" className="hidden"
        onChange={e => { if (e.target.files[0]) dateiGewaehlt(e.target.files[0]); e.target.value = '' }} />
      {!dokument && !fehler && <p className="text-xs text-navy-400 mt-1">Wird sicher in der Cloud gespeichert (max. 10 MB)</p>}
      {fehler && <p className="text-xs text-red-500 mt-1">{fehler}</p>}
    </div>
  )
}

// ─── Übersicht-Tab ─────────────────────────────────────────────────────────────
function UebersichtTab({ immobilie, onSave }) {
  const [form, setForm] = useState({ ...immobilie })
  const [bearbeiten, setBearbeiten] = useState(false)

  const f = (val, suffix = '') => val ? `${val}${suffix}` : '—'

  return (
    <div className="space-y-6">
      {!bearbeiten ? (
        <>
          <div className="grid grid-cols-2 gap-4">
            {[
              { label: 'Adresse', value: immobilie.adresse || '—', icon: MapPin },
              { label: 'Kaufpreis', value: euro(immobilie.kaufpreis), icon: Euro },
              { label: 'Wohnfläche', value: f(immobilie.flaeche, ' m²'), icon: Maximize2 },
              { label: 'Zimmer', value: f(immobilie.zimmer), icon: DoorOpen },
              { label: 'Kaufdatum', value: datumDE(immobilie.kaufdatum), icon: Calendar },
            ].map(({ label, value, icon: Icon }) => (
              <div key={label} className="card">
                <div className="flex items-center gap-2 mb-1">
                  <Icon size={13} className="text-navy-400" />
                  <p className="text-xs text-navy-400 uppercase tracking-widest">{label}</p>
                </div>
                <p className="text-base font-semibold text-navy-700">{value}</p>
              </div>
            ))}
          </div>
          <button className="btn-secondary" onClick={() => setBearbeiten(true)}><Edit2 size={14} /> Daten bearbeiten</button>
        </>
      ) : (
        <div className="card space-y-4">
          <h3 className="font-serif text-lg font-semibold text-navy-700">Immobilie bearbeiten</h3>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="sm:col-span-2">
              <label className="label">Bezeichnung</label>
              <input className="input" value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} />
            </div>
            <div className="sm:col-span-2">
              <label className="label">Adresse</label>
              <input className="input" value={form.adresse} onChange={e => setForm({ ...form, adresse: e.target.value })} />
            </div>
            <div>
              <label className="label">Wohnfläche (m²)</label>
              <input className="input" type="number" value={form.flaeche} onChange={e => setForm({ ...form, flaeche: e.target.value })} />
            </div>
            <div>
              <label className="label">Anzahl Zimmer</label>
              <input className="input" type="number" step="0.5" value={form.zimmer} onChange={e => setForm({ ...form, zimmer: e.target.value })} />
            </div>
            <div>
              <label className="label">Kaufpreis (€)</label>
              <input className="input" type="number" value={form.kaufpreis} onChange={e => setForm({ ...form, kaufpreis: e.target.value })} />
            </div>
            <div>
              <label className="label">Kaufdatum</label>
              <KaufdatumInput value={form.kaufdatum} onChange={v => setForm({ ...form, kaufdatum: v })} />
            </div>
          </div>
          <div className="flex gap-2">
            <button className="btn-primary" onClick={() => { onSave({ ...immobilie, ...form }); setBearbeiten(false) }}><Check size={14} /> Speichern</button>
            <button className="btn-secondary" onClick={() => setBearbeiten(false)}><X size={14} /> Abbrechen</button>
          </div>
        </div>
      )}
    </div>
  )
}

// ─── Mieter-Tab ───────────────────────────────────────────────────────────────
const LEER_MIETER = {
  id: null, anrede: '', name: '', telefon: '', mietbeginn: '', mietende: '',
  kaltmiete: '', nebenkosten: '', kaution: '', dokument: null,
  mwst_aktiv: false, mwst_satz: 19, dokumente: [],
}

const MIETER_DOK_TYPEN = ['Mietvertrag', 'Übergabeprotokoll Einzug', 'Übergabeprotokoll Auszug', 'Kautionsquittung', 'Sonstiges']

function MieterFormular({ initial = LEER_MIETER, onSpeichern, onAbbrechen, titel }) {
  const [form, setForm] = useState({ ...LEER_MIETER, ...initial })

  return (
    <div className="card border-emerald-200 space-y-4">
      <h3 className="font-serif text-lg font-semibold text-navy-700">{titel}</h3>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label className="label">Anrede</label>
          <select className="input" value={form.anrede} onChange={e => setForm({ ...form, anrede: e.target.value })}>
            <option value="">— keine —</option>
            <option value="Herr">Herr</option>
            <option value="Frau">Frau</option>
          </select>
        </div>
        <div>
          <label className="label">Vor- und Nachname</label>
          <input className="input" value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} placeholder="Max Mustermann" />
        </div>
        <div>
          <label className="label">Telefon (optional)</label>
          <input className="input" value={form.telefon} onChange={e => setForm({ ...form, telefon: e.target.value })} placeholder="+49 ..." />
        </div>
        <div />
        <div>
          <label className="label">Mietbeginn</label>
          <input className="input" type="date" value={form.mietbeginn} onChange={e => setForm({ ...form, mietbeginn: e.target.value })} />
        </div>
        <div>
          <label className="label">Mietende <span className="text-navy-400 font-normal normal-case">(leer = unbefristet)</span></label>
          <input className="input" type="date" value={form.mietende} onChange={e => setForm({ ...form, mietende: e.target.value })} />
        </div>
        <div>
          <label className="label">Kaltmiete (€/Mo.)</label>
          <input className="input" type="number" value={form.kaltmiete} onChange={e => setForm({ ...form, kaltmiete: e.target.value })} placeholder="0" />
        </div>
        <div>
          <label className="label">Nebenkosten (€/Mo.)</label>
          <input className="input" type="number" value={form.nebenkosten} onChange={e => setForm({ ...form, nebenkosten: e.target.value })} placeholder="0" />
        </div>
        <div>
          <label className="label">Kaution (€)</label>
          <input className="input" type="number" value={form.kaution} onChange={e => setForm({ ...form, kaution: e.target.value })} placeholder="0" />
        </div>
        {(form.kaltmiete || form.nebenkosten) && (
          <div className="flex items-center rounded-xl px-3 py-2" style={{ background: 'var(--hint-info-bg)', border: '1px solid var(--hint-info-border)' }}>
            <div>
              <p className="text-xs text-brand-600 font-medium">Warmmiete (Netto)</p>
              <p className="text-base font-bold text-brand-700">{euro(+form.kaltmiete + +form.nebenkosten)}/Mo.</p>
            </div>
          </div>
        )}
        {/* MwSt-Option */}
        <div className="sm:col-span-2">
          <div className="flex items-center gap-3 rounded-xl px-4 py-3" style={{ background: 'var(--bg-hover)', border: '1px solid var(--border)' }}>
            <input
              id="mwst_toggle"
              type="checkbox"
              checked={!!form.mwst_aktiv}
              onChange={e => setForm({ ...form, mwst_aktiv: e.target.checked })}
              className="w-4 h-4 accent-brand-600 shrink-0"
            />
            <label htmlFor="mwst_toggle" className="text-sm font-medium text-navy-700 cursor-pointer flex-1">
              Miete zzgl. Mehrwertsteuer (§9 UStG — Gewerbe)
            </label>
            {form.mwst_aktiv && (
              <div className="flex items-center gap-1.5 shrink-0">
                <input
                  type="number"
                  value={form.mwst_satz}
                  onChange={e => setForm({ ...form, mwst_satz: +e.target.value })}
                  className="input w-16 text-center py-1 text-sm"
                  min="0" max="30"
                />
                <span className="text-sm text-navy-500">%</span>
              </div>
            )}
          </div>
          {form.mwst_aktiv && (form.kaltmiete || form.nebenkosten) && (
            <div className="mt-2 rounded-xl px-4 py-3 space-y-1 text-sm" style={{ background: '#fff9ed', border: '1px solid #fde68a' }}>
              {(() => {
                const netto = +form.kaltmiete + +form.nebenkosten
                const mwst = netto * (form.mwst_satz / 100)
                return <>
                  <div className="flex justify-between text-navy-500"><span>Netto</span><span>{euro(netto)}/Mo.</span></div>
                  <div className="flex justify-between text-amber-700"><span>MwSt. {form.mwst_satz}%</span><span>+ {euro(mwst)}/Mo.</span></div>
                  <div className="flex justify-between font-bold text-navy-700 border-t pt-1" style={{ borderColor: '#fde68a' }}><span>Brutto (Zahlbetrag)</span><span>{euro(netto + mwst)}/Mo.</span></div>
                </>
              })()}
            </div>
          )}
        </div>
      </div>
      {/* Dokumente */}
      <div className="space-y-2">
        <p className="label">Dokumente</p>
        {(form.dokumente || []).map((dok, idx) => (
          <div key={idx} className="flex items-center gap-2 rounded-xl px-3 py-2.5" style={{ background: 'var(--bg-hover)', border: '1px solid var(--border)' }}>
            <FileText size={14} className="text-brand-500 shrink-0" />
            <span className="flex-1 min-w-0">
              <span className="text-xs font-medium block truncate" style={{ color: 'var(--text-primary)' }}>{dok.typ}</span>
              <span className="text-[11px] truncate block" style={{ color: 'var(--text-faint)' }}>{dok.name}</span>
            </span>
            {dok.pfad && (
              <button type="button" onClick={() => oeffneDatei(dok.pfad)} className="text-xs text-brand-500 hover:text-brand-600 shrink-0">Öffnen</button>
            )}
            <button type="button" onClick={() => setForm(f => ({ ...f, dokumente: f.dokumente.filter((_, i) => i !== idx) }))}
              className="p-1 text-red-400 hover:text-red-600 shrink-0"><Trash2 size={13} /></button>
          </div>
        ))}
        <MieterDokumentHinzufuegen onAdd={dok => setForm(f => ({ ...f, dokumente: [...(f.dokumente || []), dok] }))} />
      </div>
      <div className="flex gap-2">
        <button className="btn-primary" onClick={() => { if (form.name) onSpeichern(form) }}><Check size={14} /> Speichern</button>
        <button className="btn-secondary" onClick={onAbbrechen}><X size={14} /> Abbrechen</button>
      </div>
    </div>
  )
}

function MieterDokumentHinzufuegen({ onAdd }) {
  const [offen, setOffen] = useState(false)
  const [typ, setTyp] = useState(MIETER_DOK_TYPEN[0])
  const [dokument, setDokument] = useState(null)

  function bestaetigen() {
    if (!dokument) return
    onAdd({ ...dokument, typ })
    setDokument(null); setTyp(MIETER_DOK_TYPEN[0]); setOffen(false)
  }

  if (!offen) return (
    <button type="button" className="btn-secondary text-sm" onClick={() => setOffen(true)}>
      <Plus size={14} /> Dokument hinzufügen
    </button>
  )

  return (
    <div className="rounded-xl p-3 space-y-3" style={{ background: 'var(--bg-hover)', border: '1px solid var(--border)' }}>
      <div>
        <label className="label">Dokumenttyp</label>
        <select className="input" value={typ} onChange={e => setTyp(e.target.value)}>
          {MIETER_DOK_TYPEN.map(t => <option key={t} value={t}>{t}</option>)}
        </select>
      </div>
      <DokumentUpload label={`${typ} hochladen`} dokument={dokument} onChange={setDokument} />
      <div className="flex gap-2">
        <button type="button" className="btn-primary text-sm" onClick={bestaetigen} disabled={!dokument}><Check size={13} /> Hinzufügen</button>
        <button type="button" className="btn-secondary text-sm" onClick={() => { setOffen(false); setDokument(null) }}><X size={13} /> Abbrechen</button>
      </div>
    </div>
  )
}

// ─── Mietentwicklung (Staffelmiete / Mieterhöhungen) ──────────────────────────
const LEER_STAFFEL = { id: null, datum: '', kaltmiete: '', nebenkosten: '' }

function MietverlaufBlock({ mieter, onSpeichern }) {
  const [formOffen, setFormOffen] = useState(false)
  const [form, setForm] = useState(LEER_STAFFEL)
  const [bearbId, setBearbId] = useState(null)

  const staffel = mieter.mietstaffel || []
  const verlauf = [
    { datum: mieter.mietbeginn || '—', kaltmiete: +mieter.kaltmiete || 0, nebenkosten: +mieter.nebenkosten || 0, ausgang: true },
    ...staffel,
  ].filter(e => e.datum).sort((a, b) => a.datum.localeCompare(b.datum))

  const chartDaten = verlauf.map(e => ({
    datum: e.datum === '—' ? 'Start' : datumDE(e.datum),
    Kaltmiete: +e.kaltmiete || 0,
    Warmmiete: (+e.kaltmiete || 0) + (+e.nebenkosten || 0),
  }))

  function speichern() {
    if (!form.datum || !form.kaltmiete) return
    const eintrag = { ...form, kaltmiete: +form.kaltmiete, nebenkosten: +form.nebenkosten || 0, id: bearbId ?? Date.now().toString() }
    const neu = bearbId ? staffel.map(s => s.id === bearbId ? eintrag : s) : [...staffel, eintrag]
    onSpeichern(neu)
    setForm(LEER_STAFFEL); setBearbId(null); setFormOffen(false)
  }

  function loeschen(id) { onSpeichern(staffel.filter(s => s.id !== id)) }

  return (
    <div className="border-t border-navy-100 pt-4 space-y-3">
      <div className="flex items-center justify-between">
        <p className="text-xs font-semibold text-navy-500 uppercase tracking-widest">Mietentwicklung</p>
        {!formOffen && (
          <button onClick={() => { setBearbId(null); setForm(LEER_STAFFEL); setFormOffen(true) }}
            className="text-xs text-brand-500 hover:text-brand-600 font-medium flex items-center gap-1">
            <Plus size={13} /> Mieterhöhung
          </button>
        )}
      </div>

      {chartDaten.length > 1 && (
        <ResponsiveContainer width="100%" height={140}>
          <AreaChart data={chartDaten} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
            <defs>
              <linearGradient id={`gradMiete${mieter.id}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="5%" stopColor="#2e6b52" stopOpacity={0.3} />
                <stop offset="95%" stopColor="#2e6b52" stopOpacity={0.02} />
              </linearGradient>
            </defs>
            <CartesianGrid strokeDasharray="3 3" stroke="#e2eaf3" />
            <XAxis dataKey="datum" tick={{ fontSize: 10 }} />
            <YAxis tick={{ fontSize: 10 }} width={36} tickFormatter={v => `${v}€`} />
            <Tooltip formatter={v => euro(v)} />
            <Area type="stepAfter" dataKey="Kaltmiete" stroke="#2e6b52" strokeWidth={2} fill={`url(#gradMiete${mieter.id})`} />
          </AreaChart>
        </ResponsiveContainer>
      )}

      {formOffen && (
        <div className="rounded-xl p-3 space-y-3" style={{ background: 'var(--bg-hover)', border: '1px solid var(--border)' }}>
          <div className="flex flex-col gap-3">
            <div>
              <label className="label">Gültig ab</label>
              <input className="input" type="date" value={form.datum} onChange={e => setForm({ ...form, datum: e.target.value })} />
            </div>
            <div>
              <label className="label">Neue Kaltmiete (€)</label>
              <input className="input" type="number" value={form.kaltmiete} onChange={e => setForm({ ...form, kaltmiete: e.target.value })} placeholder="0" />
            </div>
            <div className="col-span-2">
              <label className="label">Neue Nebenkosten (€) <span className="text-navy-400 font-normal normal-case">optional, sonst bleibt der bisherige Wert</span></label>
              <input className="input" type="number" value={form.nebenkosten} onChange={e => setForm({ ...form, nebenkosten: e.target.value })} placeholder="0" />
            </div>
          </div>
          <div className="flex gap-2">
            <button className="btn-primary" onClick={speichern}><Check size={14} /> Speichern</button>
            <button className="btn-secondary" onClick={() => { setFormOffen(false); setBearbId(null) }}><X size={14} /> Abbrechen</button>
          </div>
        </div>
      )}

      {verlauf.length > 1 && (
        <div className="space-y-1.5">
          {verlauf.map((e, i) => {
            const vorher = verlauf[i - 1]
            const delta = vorher ? (+e.kaltmiete || 0) - (+vorher.kaltmiete || 0) : 0
            return (
              <div key={e.id ?? 'start'} className="flex items-center justify-between text-sm px-1">
                <span className="text-navy-500">{e.ausgang ? 'Einzug' : 'ab'} {e.datum !== '—' ? datumDE(e.datum) : ''}</span>
                <div className="flex items-center gap-2">
                  <span className="font-medium text-navy-700">{euro(e.kaltmiete)}/Mo.</span>
                  {i > 0 && delta !== 0 && (
                    <span className={`text-xs font-semibold ${delta > 0 ? 'text-brand-600' : 'text-red-500'}`}>
                      {delta > 0 ? '+' : ''}{euro(delta)}
                    </span>
                  )}
                  {!e.ausgang && (
                    <div className="flex gap-1">
                      <button onClick={() => { setForm({ ...e, kaltmiete: e.kaltmiete.toString(), nebenkosten: (e.nebenkosten || 0).toString() }); setBearbId(e.id); setFormOffen(true) }}
                        className="p-1 text-navy-400 hover:text-navy-700 rounded"><Edit2 size={12} /></button>
                      <button onClick={() => loeschen(e.id)} className="p-1 text-red-400 hover:text-red-600 rounded"><Trash2 size={12} /></button>
                    </div>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

function MieterTab({ immobilie, onSave }) {
  const mieterListe = immobilie.mieter || []
  const [formOffen, setFormOffen] = useState(false)
  const [bearbeitungId, setBearbeitungId] = useState(null)
  const [historieOffen, setHistorieOffen] = useState(false)
  const [aufgeklappt, setAufgeklappt] = useState({})

  const aktive   = mieterListe.filter(m => istAktiv(m))
  const inaktive = mieterListe.filter(m => !istAktiv(m)).sort((a, b) => b.mietende?.localeCompare(a.mietende))

  function speichern(form) {
    const eintrag = { ...form, id: bearbeitungId ?? Date.now().toString() }
    const neu = bearbeitungId
      ? mieterListe.map(m => m.id === bearbeitungId ? eintrag : m)
      : [...mieterListe, eintrag]
    onSave({ ...immobilie, mieter: neu })
    setFormOffen(false)
    setBearbeitungId(null)
  }

  function loeschen(id) {
    if (!window.confirm('Mieter wirklich löschen?')) return
    onSave({ ...immobilie, mieter: mieterListe.filter(m => m.id !== id) })
  }

  function bearbeiten(m) {
    setBearbeitungId(m.id)
    setFormOffen(true)
  }

  function staffelSpeichern(mieterId, neueStaffel) {
    onSave({ ...immobilie, mieter: mieterListe.map(m => m.id === mieterId ? { ...m, mietstaffel: neueStaffel } : m) })
  }

  const bearbeiteteMieter = bearbeitungId ? mieterListe.find(m => m.id === bearbeitungId) : null

  return (
    <div className="space-y-6">
      {/* Aktive Mieter */}
      {aktive.length === 0 && !formOffen && (
        <div className="card text-center py-8 border-dashed">
          <User size={32} className="mx-auto mb-2 text-navy-300" />
          <p className="font-serif text-lg text-navy-600 mb-1">Kein aktiver Mieter</p>
          <p className="text-sm text-navy-400">Füge den aktuellen Mieter hinzu.</p>
        </div>
      )}

      {aktive.map(m => {
        if (bearbeitungId === m.id) return (
          <MieterFormular
            key={m.id}
            initial={m}
            titel="Mieter bearbeiten"
            onSpeichern={speichern}
            onAbbrechen={() => { setFormOffen(false); setBearbeitungId(null) }}
          />
        )
        const aktuell = aktuelleMietwerte(m)
        const offen = !!aufgeklappt[m.id]
        return (
        <div key={m.id} className="card" style={{ borderLeftWidth: '4px', borderLeftColor: '#2e6b52', padding: 0, overflow: 'hidden' }}>
          {/* Header — immer sichtbar, klickbar zum Aufklappen */}
          <button
            className="w-full flex items-center justify-between gap-4 px-4 py-3 text-left hover:bg-navy-50/40 transition-colors"
            onClick={() => setAufgeklappt(s => ({ ...s, [m.id]: !s[m.id] }))}
          >
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-9 h-9 rounded-full bg-brand-500/10 flex items-center justify-center shrink-0">
                <User size={16} className="text-brand-600" />
              </div>
              <div className="min-w-0">
                <p className="font-semibold text-navy-700 truncate">{m.name}</p>
                {m.telefon && <p className="text-xs text-navy-500 truncate">{m.telefon}</p>}
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <span className="text-xs px-2 py-0.5 rounded-full font-medium hidden sm:inline" style={{ background: 'var(--hint-info-border)', color: 'var(--hint-info-text)' }}>Aktueller Mieter</span>
              <button onClick={e => { e.stopPropagation(); bearbeiten(m) }} className="p-1.5 text-navy-400 hover:text-navy-700 rounded"><Edit2 size={14} /></button>
              <button onClick={e => { e.stopPropagation(); loeschen(m.id) }} className="p-1.5 text-red-400 hover:text-red-600 rounded"><Trash2 size={14} /></button>
              {offen ? <ChevronUp size={15} className="text-navy-400" /> : <ChevronDown size={15} className="text-navy-400" />}
            </div>
          </button>

          {/* Details — nur wenn aufgeklappt */}
          {offen && <div className="px-4 pb-4 space-y-4 border-t" style={{ borderColor: 'var(--border)' }}>
          {/* Mietdaten */}
          <div className="flex flex-col gap-3 pt-3">
            <div className="card">
              <p className="text-xs text-navy-400 uppercase tracking-widest mb-1">Kaltmiete {aktuell.hatStaffel && <span className="text-brand-500">· aktuell</span>}{m.mwst_aktiv && <span className="text-amber-600"> · Netto</span>}</p>
              <p className="text-base font-bold text-brand-600">{euro(aktuell.kaltmiete)}/Mo.</p>
            </div>
            <div className="card">
              <p className="text-xs text-navy-400 uppercase tracking-widest mb-1">Nebenkosten{m.mwst_aktiv && <span className="text-amber-600"> · Netto</span>}</p>
              <p className="text-base font-bold text-navy-700">{euro(aktuell.nebenkosten)}/Mo.</p>
            </div>
            {(aktuell.kaltmiete || aktuell.nebenkosten) && (() => {
              const netto = aktuell.kaltmiete + aktuell.nebenkosten
              const mwst = m.mwst_aktiv ? netto * ((m.mwst_satz || 19) / 100) : 0
              return <>
                {m.mwst_aktiv && (
                  <div className="card" style={{ borderLeftWidth: '3px', borderLeftColor: '#d97706' }}>
                    <p className="text-xs text-amber-700 uppercase tracking-widest mb-1">MwSt. {m.mwst_satz || 19}% (§9 UStG)</p>
                    <p className="text-base font-bold text-amber-700">+ {euro(mwst)}/Mo.</p>
                    <p className="text-[10px] text-amber-600 mt-0.5">Durchlaufender Posten — ans Finanzamt abzuführen</p>
                  </div>
                )}
                <div className="card col-span-2 sm:col-span-1" style={{ borderLeftWidth: '4px', borderLeftColor: '#2e6b52' }}>
                  <p className="label mb-1">{m.mwst_aktiv ? 'Warmmiete Brutto (Zahlbetrag)' : 'Warmmiete'}</p>
                  <p className="text-base font-bold text-brand-600">{euro(netto + mwst)}/Mo.</p>
                  {m.mwst_aktiv && <p className="text-[10px] text-navy-400 mt-0.5">Netto {euro(netto)} + MwSt. {euro(mwst)}</p>}
                </div>
              </>
            })()}
            {m.kaution && (
              <div className="card">
                <p className="text-xs text-navy-400 uppercase tracking-widest mb-1">Kaution</p>
                <p className="text-base font-bold text-navy-700">{euro(m.kaution)}</p>
              </div>
            )}
            {m.mietbeginn && (
              <div className="card">
                <p className="text-xs text-navy-400 uppercase tracking-widest mb-1">Mietbeginn</p>
                <p className="text-sm font-semibold text-navy-700">{datumDE(m.mietbeginn)}</p>
              </div>
            )}
            {m.mietende && (
              <div className="card">
                <p className="text-xs text-navy-400 uppercase tracking-widest mb-1">Mietende</p>
                <p className="text-sm font-semibold text-navy-700">{datumDE(m.mietende)}</p>
              </div>
            )}
          </div>

          {/* Dokumente */}
          {((m.dokumente?.length > 0) || m.dokument) && (
            <div className="space-y-1.5">
              <p className="text-xs uppercase tracking-widest font-semibold" style={{ color: 'var(--text-faint)' }}>Dokumente</p>
              {/* Legacy: altes einzelnes Dokument */}
              {m.dokument && !(m.dokumente?.length > 0) && (
                <div className="flex items-center gap-2 p-2.5 rounded-xl text-sm" style={{ background: 'var(--bg-green-tint)', border: '1px solid var(--hint-info-border)' }}>
                  <FileText size={14} className="text-brand-500 shrink-0" />
                  <span className="flex-1 truncate font-medium" style={{ color: 'var(--text-primary)' }}>{m.dokument.name}</span>
                  <span className="text-[10px] px-1.5 py-0.5 rounded" style={{ background: 'var(--bg-card)', color: 'var(--text-faint)' }}>Mietvertrag</span>
                  <button onClick={() => oeffneDatei(m.dokument.pfad)} className="text-brand-500 hover:text-brand-600 text-xs font-medium shrink-0">Öffnen</button>
                </div>
              )}
              {(m.dokumente || []).map((dok, idx) => (
                <div key={idx} className="flex items-center gap-2 p-2.5 rounded-xl text-sm" style={{ background: 'var(--bg-green-tint)', border: '1px solid var(--hint-info-border)' }}>
                  <FileText size={14} className="text-brand-500 shrink-0" />
                  <span className="flex-1 truncate font-medium" style={{ color: 'var(--text-primary)' }}>{dok.name}</span>
                  <span className="text-[10px] px-1.5 py-0.5 rounded" style={{ background: 'var(--bg-card)', color: 'var(--text-faint)' }}>{dok.typ}</span>
                  {dok.pfad && <button onClick={() => oeffneDatei(dok.pfad)} className="text-brand-500 hover:text-brand-600 text-xs font-medium shrink-0">Öffnen</button>}
                </div>
              ))}
            </div>
          )}

          <MietverlaufBlock mieter={m} onSpeichern={neueStaffel => staffelSpeichern(m.id, neueStaffel)} />
          </div>}
        </div>
        )
      })}

      {!formOffen && (
        <button className="btn-primary" onClick={() => { setBearbeitungId(null); setFormOffen(true) }}>
          <Plus size={15} /> Mieter hinzufügen
        </button>
      )}

      {/* Frühere Mieter */}
      {inaktive.length > 0 && (
        <div>
          <button
            onClick={() => setHistorieOffen(!historieOffen)}
            className="flex items-center gap-2 text-sm text-navy-500 hover:text-navy-700 font-medium"
          >
            {historieOffen ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
            Frühere Mieter ({inaktive.length})
          </button>

          {historieOffen && (
            <div className="mt-3 space-y-3">
              {inaktive.map(m => bearbeitungId === m.id ? (
                <MieterFormular
                  key={m.id}
                  initial={m}
                  titel="Mieter bearbeiten"
                  onSpeichern={speichern}
                  onAbbrechen={() => { setFormOffen(false); setBearbeitungId(null) }}
                />
              ) : (
                <div key={m.id} className="card opacity-75 space-y-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-3">
                      <div className="w-9 h-9 rounded-full bg-navy-100 flex items-center justify-center shrink-0">
                        <User size={16} className="text-navy-400" />
                      </div>
                      <div>
                        <p className="font-semibold text-navy-700 text-sm">{m.name}</p>
                        <p className="text-xs text-navy-400">
                          {m.mietbeginn ? datumDE(m.mietbeginn) : '?'} – {m.mietende ? datumDE(m.mietende) : '?'}
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-xs bg-navy-100 text-navy-500 px-2 py-0.5 rounded-full">Inaktiv</span>
                      <button onClick={() => bearbeiten(m)} className="p-1 text-navy-400 hover:text-navy-700 rounded"><Edit2 size={13} /></button>
                      <button onClick={() => loeschen(m.id)} className="p-1 text-red-400 hover:text-red-600 rounded"><Trash2 size={13} /></button>
                    </div>
                  </div>
                  <div className="flex gap-4 text-xs text-navy-600">
                    {m.kaltmiete && <span>Kalt: <strong>{euro(m.kaltmiete)}</strong></span>}
                    {m.nebenkosten && <span>NK: <strong>{euro(m.nebenkosten)}</strong></span>}
                    {(m.kaltmiete || m.nebenkosten) && (
                      <span>Warm: <strong>{euro((+m.kaltmiete || 0) + (+m.nebenkosten || 0))}</strong></span>
                    )}
                  </div>
                  {(m.dokumente?.length > 0 || m.dokument) && (
                    <div className="flex flex-wrap gap-2">
                      {m.dokument && !(m.dokumente?.length > 0) && (
                        <button onClick={() => oeffneDatei(m.dokument.pfad)} className="flex items-center gap-1 text-xs text-brand-500 hover:text-brand-600">
                          <FileText size={12} /> {m.dokument.name}
                        </button>
                      )}
                      {(m.dokumente || []).map((dok, idx) => dok.pfad && (
                        <button key={idx} onClick={() => oeffneDatei(dok.pfad)} className="flex items-center gap-1 text-xs text-brand-500 hover:text-brand-600">
                          <FileText size={12} /> {dok.typ}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Formular nur für neuen Mieter */}
      {formOffen && !bearbeitungId && (
        <MieterFormular
          initial={LEER_MIETER}
          titel="Neuer Mieter"
          onSpeichern={speichern}
          onAbbrechen={() => { setFormOffen(false); setBearbeitungId(null) }}
        />
      )}
    </div>
  )
}

// ─── Finanzierung-Tab (Multi-Kredit) ──────────────────────────────────────────
const LEER_SONDERTILGUNG = { id: null, datum: '', betrag: '', beschreibung: '' }
const LEER_KREDIT = {
  id: null, bezeichnung: '', modus: 'manuell',
  hausgeld: '', zinsen: '', tilgung: '', bank: '', restschuld: '',
  darlehensbetrag: '', zinssatz: '', tilgungssatz: '',
  sondertilgungen: [],
}

function kreditZinsen(k) {
  if (k.modus === 'annuitaet' && k.darlehensbetrag && k.zinssatz)
    return +k.darlehensbetrag * +k.zinssatz / 100 / 12
  return +k.zinsen || 0
}
function kreditTilgung(k) {
  const z = kreditZinsen(k)
  if (k.modus === 'annuitaet' && k.darlehensbetrag && k.zinssatz && k.tilgungssatz)
    return berechneAnnuitaet(+k.darlehensbetrag, +k.zinssatz, +k.tilgungssatz) - z
  return +k.tilgung || 0
}

function KreditFormular({ initial, onSpeichern, onAbbrechen }) {
  const [form, setForm] = useState({ ...LEER_KREDIT, ...initial })
  const annRate = form.modus === 'annuitaet'
    ? berechneAnnuitaet(+form.darlehensbetrag, +form.zinssatz, +form.tilgungssatz) : null

  return (
    <div className="card border-brand-300 space-y-5">
      <h4 className="font-serif font-semibold text-navy-700">{initial?.id ? 'Kredit bearbeiten' : 'Neuen Kredit anlegen'}</h4>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="sm:col-span-2">
          <label className="label">Bezeichnung</label>
          <input className="input" value={form.bezeichnung} onChange={e => setForm({ ...form, bezeichnung: e.target.value })} placeholder="z.B. Hauptdarlehen Sparkasse" />
        </div>
        <div className="sm:col-span-2">
          <label className="label">Kreditgeber / Bank</label>
          <input className="input" value={form.bank} onChange={e => setForm({ ...form, bank: e.target.value })} placeholder="z.B. Sparkasse Friedrichshafen" />
        </div>
      </div>

      <div>
        <label className="label mb-2">Eingabemodus</label>
        <div className="flex gap-1 p-1 rounded-xl w-fit" style={{ background: 'var(--bg-warm-tint)' }}>
          <button onClick={() => setForm({ ...form, modus: 'manuell' })}
            className={`px-4 py-1.5 rounded-lg text-sm font-medium transition-colors ${form.modus !== 'annuitaet' ? 'bg-[var(--bg-input)] text-navy-700 shadow-sm' : 'text-navy-500'}`}>
            Manuell (€)
          </button>
          <button onClick={() => setForm({ ...form, modus: 'annuitaet' })}
            className={`flex items-center gap-1.5 px-4 py-1.5 rounded-lg text-sm font-medium transition-colors ${form.modus === 'annuitaet' ? 'bg-[var(--bg-input)] text-navy-700 shadow-sm' : 'text-navy-500'}`}>
            <Calculator size={13} /> Annuitätendarlehen
          </button>
        </div>
      </div>

      {form.modus === 'annuitaet' ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div className="sm:col-span-2">
            <label className="label">Darlehensbetrag (€)</label>
            <input className="input" type="number" value={form.darlehensbetrag} onChange={e => setForm({ ...form, darlehensbetrag: e.target.value })} placeholder="z.B. 250000" />
          </div>
          <div>
            <label className="label">Zinssatz (% p.a.)</label>
            <input className="input" type="number" step="0.01" value={form.zinssatz} onChange={e => setForm({ ...form, zinssatz: e.target.value })} placeholder="z.B. 3.5" />
          </div>
          <div>
            <label className="label">Tilgungssatz (% p.a.)</label>
            <input className="input" type="number" step="0.01" value={form.tilgungssatz} onChange={e => setForm({ ...form, tilgungssatz: e.target.value })} placeholder="z.B. 2.0" />
          </div>
          {annRate > 0 && (
            <div className="sm:col-span-2 bg-brand-500/10 border border-brand-500/30 rounded-xl px-4 py-3">
              <p className="text-xs text-brand-600 font-medium uppercase tracking-widest mb-1">Monatliche Rate</p>
              <p className="text-2xl font-bold text-navy-700">{euro(annRate)}<span className="text-sm font-normal text-navy-400">/Mo.</span></p>
              <div className="flex gap-4 text-xs text-navy-500 mt-1">
                <span>Zinsen: <strong>{euro(+form.darlehensbetrag * +form.zinssatz / 100 / 12)}</strong></span>
                <span>Tilgung: <strong>{euro(annRate - (+form.darlehensbetrag * +form.zinssatz / 100 / 12))}</strong></span>
              </div>
            </div>
          )}
          <div className="sm:col-span-2">
            <label className="label">Aktuelle Restschuld (€)</label>
            <input className="input" type="number" value={form.restschuld} onChange={e => setForm({ ...form, restschuld: e.target.value })} placeholder="0" />
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="label">Zinsen (€/Mo.)</label>
            <input className="input" type="number" value={form.zinsen} onChange={e => setForm({ ...form, zinsen: e.target.value })} placeholder="0" />
          </div>
          <div>
            <label className="label">Tilgung (€/Mo.)</label>
            <input className="input" type="number" value={form.tilgung} onChange={e => setForm({ ...form, tilgung: e.target.value })} placeholder="0" />
          </div>
          <div className="sm:col-span-2">
            <label className="label">Aktuelle Restschuld (€)</label>
            <input className="input" type="number" value={form.restschuld} onChange={e => setForm({ ...form, restschuld: e.target.value })} placeholder="0" />
          </div>
        </div>
      )}

      <div>
        <label className="label">Hausgeld (€/Mo.) <span className="text-navy-400 font-normal normal-case">— nur beim ersten Kredit eintragen</span></label>
        <input className="input" type="number" value={form.hausgeld} onChange={e => setForm({ ...form, hausgeld: e.target.value })} placeholder="0" />
      </div>

      <div className="flex gap-2">
        <button className="btn-primary" onClick={() => onSpeichern({ ...form, _annRate: annRate, id: form.id ?? Date.now().toString() })}>
          <Check size={14} /> Speichern
        </button>
        <button className="btn-secondary" onClick={onAbbrechen}><X size={14} /> Abbrechen</button>
      </div>
    </div>
  )
}

function FinanzierungTab({ immobilie, onSave }) {
  // Backward-Compat: finanzierung → kredite[0]
  const roheKredite = immobilie.kredite?.length > 0
    ? immobilie.kredite
    : (immobilie.finanzierung && (immobilie.finanzierung.zinssatz || immobilie.finanzierung.zinsen || immobilie.finanzierung.hausgeld)
        ? [{ ...immobilie.finanzierung, id: immobilie.finanzierung.id || '1', bezeichnung: immobilie.finanzierung.bezeichnung || 'Kredit 1' }]
        : [])

  const [kredite, setKredite] = useState(roheKredite)
  const [formOffen, setFormOffen] = useState(false)
  const [bearbeitenId, setBearbeitenId] = useState(null)
  const [stFormOffen, setStFormOffen] = useState(false)
  const [stKreditId, setStKreditId] = useState(null)
  const [stForm, setStForm] = useState(LEER_SONDERTILGUNG)
  const [stBearbId, setStBearbId] = useState(null)

  function speichereKredite(neueKredite) {
    setKredite(neueKredite)
    onSave({ ...immobilie, kredite: neueKredite })
  }

  function kreditSpeichern(k) {
    const neu = bearbeitenId
      ? kredite.map(x => x.id === bearbeitenId ? k : x)
      : [...kredite, k]
    speichereKredite(neu)
    setFormOffen(false); setBearbeitenId(null)
  }

  function kreditLoeschen(id) {
    speichereKredite(kredite.filter(k => k.id !== id))
  }

  function stSpeichern() {
    if (!stForm.datum || !stForm.betrag) return
    const eintrag = { ...stForm, betrag: +stForm.betrag, id: stBearbId ?? Date.now().toString() }
    const neu = kredite.map(k => {
      if (k.id !== stKreditId) return k
      const st = k.sondertilgungen || []
      return { ...k, sondertilgungen: stBearbId ? st.map(s => s.id === stBearbId ? eintrag : s) : [...st, eintrag] }
    })
    speichereKredite(neu)
    setStForm(LEER_SONDERTILGUNG); setStBearbId(null); setStFormOffen(false); setStKreditId(null)
  }

  function stLoeschen(kreditId, stId) {
    const neu = kredite.map(k => k.id !== kreditId ? k : { ...k, sondertilgungen: (k.sondertilgungen || []).filter(s => s.id !== stId) })
    speichereKredite(neu)
  }

  // Cashflow: nur Kaltmiete relevant, Nebenkosten sind durchlaufende Posten
  const aktiveMieter = (immobilie.mieter || []).filter(m => istAktiv(m))
  const gesamtKaltmiete = aktiveMieter.reduce((s, m) => s + (aktuelleMietwerte(m)?.kaltmiete || 0), 0)
  const gesamtNebenkosten = aktiveMieter.reduce((s, m) => s + (aktuelleMietwerte(m)?.nebenkosten || 0), 0)
  const mwstAktiv = aktiveMieter.some(m => m.mwst_aktiv)
  const mwstSatz = aktiveMieter.find(m => m.mwst_aktiv)?.mwst_satz || 19
  const gesamtZinsen = kredite.reduce((s, k) => s + kreditZinsen(k), 0)
  const gesamtTilgung = kredite.reduce((s, k) => s + kreditTilgung(k), 0)
  const gesamtHausgeld = kredite.reduce((s, k) => s + (+k.hausgeld || 0), 0)
  const gesamtBelastung = gesamtZinsen + gesamtTilgung + gesamtHausgeld
  const cashflow = gesamtKaltmiete - gesamtBelastung

  return (
    <div className="space-y-6">
      {/* Cashflow */}
      {(gesamtKaltmiete > 0 || gesamtBelastung > 0) && (
        <div className="card" style={{ borderLeftWidth: '4px', borderLeftColor: '#321f13' }}>
          <p className="label mb-3">Monatlicher Cashflow</p>
          <div className="space-y-2 text-sm">
            {gesamtKaltmiete > 0 && (
              <div className="flex justify-between">
                <span className="text-navy-400">Kaltmiete{mwstAktiv ? ' (Netto)' : ''} gesamt</span>
                <span className="text-brand-600 font-medium">+ {euro(gesamtKaltmiete)}</span>
              </div>
            )}
            {gesamtNebenkosten > 0 && (
              <div className="flex justify-between text-xs text-navy-400 italic">
                <span>Nebenkosten gesamt (durchlaufend)</span>
                <span>{euro(gesamtNebenkosten)} → Mieter</span>
              </div>
            )}
            {mwstAktiv && (
              <div className="flex justify-between text-amber-600 text-xs">
                <span>MwSt. {mwstSatz}% (durchlaufend)</span>
                <span>→ Finanzamt</span>
              </div>
            )}
            {gesamtZinsen > 0 && <div className="flex justify-between"><span className="text-navy-400">Zinsen gesamt</span><span className="text-red-500">− {euro(gesamtZinsen)}</span></div>}
            {gesamtTilgung > 0 && <div className="flex justify-between"><span className="text-navy-400">Tilgung gesamt</span><span className="text-red-500">− {euro(gesamtTilgung)}</span></div>}
            {gesamtHausgeld > 0 && <div className="flex justify-between"><span className="text-navy-400">Hausgeld</span><span className="text-red-500">− {euro(gesamtHausgeld)}</span></div>}
            <div className="border-t pt-2 flex justify-between font-bold text-base" style={{ borderColor: 'var(--border)' }}>
              <span className="text-navy-700">Netto-Cashflow</span>
              <span className={cashflow >= 0 ? 'text-brand-600' : 'text-red-500'}>{cashflow >= 0 ? '+' : ''}{euro(cashflow)}</span>
            </div>
          </div>
        </div>
      )}

      {/* Kredit-Liste */}
      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <h3 className="font-semibold text-navy-700">Kredite ({kredite.length})</h3>
          {!formOffen && (
            <button onClick={() => { setBearbeitenId(null); setFormOffen(true) }}
              className="text-xs text-brand-500 hover:text-brand-600 font-medium flex items-center gap-1">
              <Plus size={13} /> Kredit hinzufügen
            </button>
          )}
        </div>

        {formOffen && (
          <KreditFormular
            initial={bearbeitenId ? kredite.find(k => k.id === bearbeitenId) : null}
            onSpeichern={kreditSpeichern}
            onAbbrechen={() => { setFormOffen(false); setBearbeitenId(null) }}
          />
        )}

        {kredite.length === 0 && !formOffen && (
          <p className="text-sm text-navy-400">Noch kein Kredit eingetragen.</p>
        )}

        {kredite.map(k => {
          const z = kreditZinsen(k); const t = kreditTilgung(k)
          const rs = k.restschuld ? +k.restschuld : (k.darlehensbetrag ? +k.darlehensbetrag : null)
          const sonderSumme = (k.sondertilgungen || []).reduce((s, x) => s + (+x.betrag || 0), 0)
          const rsNachSonder = rs !== null ? Math.max(0, rs - sonderSumme) : null
          const stOffen = stFormOffen && stKreditId === k.id
          return (
            <div key={k.id} className="card space-y-3">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <p className="font-semibold text-navy-700">{k.bezeichnung || k.bank || 'Kredit'}</p>
                  {k.bank && k.bezeichnung && <p className="text-xs text-navy-400">{k.bank}</p>}
                </div>
                <div className="flex gap-1 shrink-0">
                  <button onClick={() => { setBearbeitenId(k.id); setFormOffen(true) }} className="p-1.5 text-navy-400 hover:text-navy-700 rounded"><Edit2 size={13} /></button>
                  <button onClick={() => kreditLoeschen(k.id)} className="p-1.5 text-red-400 hover:text-red-600 rounded"><Trash2 size={13} /></button>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2 text-sm">
                {k.modus === 'annuitaet' && k.darlehensbetrag && <div><p className="text-xs text-navy-400">Darlehensbetrag</p><p className="font-bold text-navy-700">{euro(k.darlehensbetrag)}</p></div>}
                {k._annRate > 0 && <div><p className="text-xs text-navy-400">Monatl. Rate</p><p className="font-bold text-navy-700">{euro(k._annRate)}</p></div>}
                {k.zinssatz && <div><p className="text-xs text-navy-400">Zinssatz</p><p className="font-bold text-navy-700">{k.zinssatz} %</p></div>}
                {k.tilgungssatz && <div><p className="text-xs text-navy-400">Tilgungssatz</p><p className="font-bold text-navy-700">{k.tilgungssatz} %</p></div>}
                {z > 0 && <div><p className="text-xs text-navy-400">Zinsen</p><p className="font-bold text-navy-700">{euro(z)}/Mo.</p></div>}
                {t > 0 && <div><p className="text-xs text-navy-400">Tilgung</p><p className="font-bold text-navy-700">{euro(t)}/Mo.</p></div>}
                {rsNachSonder !== null && <div className="col-span-2" style={{ background: 'var(--bg-hover)', borderRadius: 8, padding: '8px 10px' }}><p className="text-xs text-navy-400">Aktuelle Restschuld</p><p className="font-bold text-navy-700">{euro(rsNachSonder)}{sonderSumme > 0 && <span className="text-xs text-navy-400 ml-1">(inkl. {euro(sonderSumme)} Sondertilg.)</span>}</p></div>}
              </div>

              <TilgungsplanChart finanzierung={k} />

              {/* Sondertilgungen */}
              <div className="space-y-2 pt-1 border-t" style={{ borderColor: 'var(--border)' }}>
                <div className="flex items-center justify-between">
                  <p className="text-xs font-medium text-navy-500 uppercase tracking-widest">Sondertilgungen</p>
                  {!stOffen && (
                    <button onClick={() => { setStKreditId(k.id); setStBearbId(null); setStForm(LEER_SONDERTILGUNG); setStFormOffen(true) }}
                      className="text-xs text-brand-500 hover:text-brand-600 font-medium flex items-center gap-1">
                      <Plus size={11} /> Hinzufügen
                    </button>
                  )}
                </div>
                {stOffen && (
                  <div className="space-y-3 p-3 rounded-lg" style={{ background: 'var(--bg-hover)' }}>
                    <div className="grid grid-cols-2 gap-3">
                      <div><label className="label">Datum</label><input className="input" type="date" value={stForm.datum} onChange={e => setStForm({ ...stForm, datum: e.target.value })} /></div>
                      <div><label className="label">Betrag (€)</label><input className="input" type="number" value={stForm.betrag} onChange={e => setStForm({ ...stForm, betrag: e.target.value })} /></div>
                      <div className="col-span-2"><label className="label">Beschreibung (optional)</label><input className="input" value={stForm.beschreibung} onChange={e => setStForm({ ...stForm, beschreibung: e.target.value })} placeholder="z.B. Jahres-Sondertilgung 2025" /></div>
                    </div>
                    <div className="flex gap-2">
                      <button className="btn-primary" onClick={stSpeichern}><Check size={13} /> Speichern</button>
                      <button className="btn-secondary" onClick={() => { setStFormOffen(false); setStKreditId(null) }}><X size={13} /> Abbrechen</button>
                    </div>
                  </div>
                )}
                {(k.sondertilgungen || []).length === 0 && !stOffen && <p className="text-xs text-navy-400">Keine Sondertilgungen.</p>}
                {(k.sondertilgungen || []).sort((a, b) => b.datum.localeCompare(a.datum)).map(st => (
                  <div key={st.id} className="flex items-center gap-2 text-sm">
                    <div className="flex-1">
                      <span className="text-navy-700">{st.beschreibung || 'Sondertilgung'}</span>
                      <span className="text-navy-400 ml-2 text-xs">{datumDE(st.datum)}</span>
                    </div>
                    <span className="font-bold text-brand-600">{euro(st.betrag)}</span>
                    <button onClick={() => { setStForm({ ...st, betrag: st.betrag.toString() }); setStBearbId(st.id); setStKreditId(k.id); setStFormOffen(true) }} className="p-1 text-navy-400 hover:text-navy-700 rounded"><Edit2 size={12} /></button>
                    <button onClick={() => stLoeschen(k.id, st.id)} className="p-1 text-red-400 hover:text-red-600 rounded"><Trash2 size={12} /></button>
                  </div>
                ))}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

// ─── Instandhaltung-Tab ───────────────────────────────────────────────────────
const LEER_MASSNAHME = { id: null, datum: '', kategorie: 'Sonstiges', beschreibung: '', betrag: '', dokument: null }
const INSTANDHALTUNG_KATEGORIEN = [
  'Heizung', 'Sanitär / Bad', 'Elektrik', 'Dach', 'Fassade / Außen',
  'Böden / Parkett', 'Fenster / Türen', 'Küche', 'Garten / Außenanlage',
  'Sicherheitstechnik', 'Versicherungsschaden', 'Sonstiges'
]

function InstandhaltungTab({ immobilie, onSave }) {
  const [formOffen, setFormOffen] = useState(false)
  const [form, setForm] = useState(LEER_MASSNAHME)
  const [bearbeitungId, setBearbeitungId] = useState(null)

  const massnahmen = (immobilie.instandhaltung || []).sort((a, b) => b.datum.localeCompare(a.datum))
  const gesamtBetrag = massnahmen.reduce((s, m) => s + (Number(m.betrag) || 0), 0)
  const jahre = [...new Set(massnahmen.map(m => m.datum?.slice(0, 4)).filter(Boolean))].sort((a, b) => b - a)

  function speichern() {
    if (!form.datum || !form.beschreibung) return
    const eintrag = { ...form, betrag: Number(form.betrag) || 0, id: bearbeitungId ?? Date.now().toString() }
    const liste = bearbeitungId
      ? immobilie.instandhaltung.map(m => m.id === bearbeitungId ? eintrag : m)
      : [...(immobilie.instandhaltung || []), eintrag]
    onSave({ ...immobilie, instandhaltung: liste })
    setForm(LEER_MASSNAHME); setBearbeitungId(null); setFormOffen(false)
  }

  return (
    <div className="space-y-6">
      <div className="flex items-start gap-2 bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 text-sm text-amber-800">
        <AlertCircle size={15} className="shrink-0 mt-0.5 text-amber-500" />
        <span>Alle Maßnahmen und Rechnungen werden hier gesammelt — perfekt für die Steuererklärung.</span>
      </div>

      {massnahmen.length > 0 && (
        <div className="grid grid-cols-2 gap-3">
          <div className="card text-center">
            <p className="text-xs text-navy-400 uppercase tracking-widest mb-1">Maßnahmen gesamt</p>
            <p className="text-xl font-bold text-navy-700">{massnahmen.length}</p>
          </div>
          <div className="card text-center">
            <p className="text-xs text-navy-400 uppercase tracking-widest mb-1">Kosten gesamt</p>
            <p className="text-xl font-bold text-navy-700">{euro(gesamtBetrag)}</p>
          </div>
        </div>
      )}

      {!formOffen ? (
        <button className="btn-primary" onClick={() => setFormOffen(true)}><Plus size={15} /> Maßnahme eintragen</button>
      ) : (
        <div className="card border-amber-200 space-y-4">
          <h3 className="font-serif text-lg font-semibold text-navy-700">{bearbeitungId ? 'Bearbeiten' : 'Neue Maßnahme'}</h3>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="label">Datum</label>
              <input className="input" type="date" value={form.datum} onChange={e => setForm({ ...form, datum: e.target.value })} />
            </div>
            <div>
              <label className="label">Kategorie</label>
              <select className="input" value={form.kategorie} onChange={e => setForm({ ...form, kategorie: e.target.value })}>
                {INSTANDHALTUNG_KATEGORIEN.map(k => <option key={k} value={k}>{k}</option>)}
              </select>
            </div>
            <div className="sm:col-span-2">
              <label className="label">Beschreibung</label>
              <input className="input" value={form.beschreibung} onChange={e => setForm({ ...form, beschreibung: e.target.value })} placeholder="z.B. Heizungswartung durch Fa. Müller" />
            </div>
            <div>
              <label className="label">Kosten (€)</label>
              <input className="input" type="number" value={form.betrag} onChange={e => setForm({ ...form, betrag: e.target.value })} placeholder="0" />
            </div>
          </div>
          <DokumentUpload label="Rechnung hochladen" dokument={form.dokument} onChange={dok => setForm({ ...form, dokument: dok })} />
          <div className="flex gap-2">
            <button className="btn-primary" onClick={speichern}><Check size={14} /> Speichern</button>
            <button className="btn-secondary" onClick={() => { setFormOffen(false); setForm(LEER_MASSNAHME); setBearbeitungId(null) }}><X size={14} /> Abbrechen</button>
          </div>
        </div>
      )}

      {massnahmen.length === 0 ? (
        <div className="card text-center py-8 border-dashed">
          <Wrench size={32} className="mx-auto mb-2 text-navy-300" />
          <p className="font-serif text-lg text-navy-600 mb-1">Noch keine Maßnahmen</p>
          <p className="text-sm text-navy-400">Erfasse Reparaturen und Wartungen für die Steuererklärung.</p>
        </div>
      ) : (
        <div className="space-y-6">
          {jahre.map(jahr => {
            const eintraege = massnahmen.filter(m => m.datum?.startsWith(jahr))
            const jahresSumme = eintraege.reduce((s, m) => s + (Number(m.betrag) || 0), 0)
            return (
              <div key={jahr}>
                <div className="flex items-center justify-between mb-3">
                  <p className="text-xs text-navy-400 uppercase tracking-widest font-semibold">{jahr}</p>
                  <span className="text-xs text-navy-500 font-semibold">{euro(jahresSumme)}</span>
                </div>
                <div className="card p-0 overflow-hidden">
                  {eintraege.map((m, i) => (
                    <div key={m.id} className={`px-4 py-3 flex items-start gap-3 hover:bg-navy-50/40 ${i < eintraege.length - 1 ? 'border-b border-navy-50' : ''}`}>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-xs bg-navy-100 text-navy-600 px-2 py-0.5 rounded-full">{m.kategorie}</span>
                          {m.dokument?.pfad && (
                            <button onClick={() => oeffneDatei(m.dokument.pfad)}
                              className="flex items-center gap-1 text-xs text-brand-500 hover:text-brand-600">
                              <FileText size={12} /> Rechnung
                            </button>
                          )}
                          {m.dokument && !m.dokument.pfad && m.dokument._fileName && (
                            <span className="flex items-center gap-1 text-xs text-navy-400"><FileText size={12} /> {m.dokument._fileName} (alte Version, nicht mehr verfügbar)</span>
                          )}
                        </div>
                        <p className="text-sm font-medium text-navy-700 mt-1">{m.beschreibung}</p>
                        <p className="text-xs text-navy-400">{datumDE(m.datum)}</p>
                      </div>
                      <div className="text-right shrink-0">
                        <p className="text-sm font-bold text-navy-700">{m.betrag ? euro(m.betrag) : '—'}</p>
                        <div className="flex gap-1 justify-end mt-1">
                          <button onClick={() => { setForm({ ...m, betrag: m.betrag?.toString() || '' }); setBearbeitungId(m.id); setFormOffen(true) }}
                            className="p-1 text-navy-400 hover:text-navy-700 rounded"><Edit2 size={13} /></button>
                          <button onClick={() => onSave({ ...immobilie, instandhaltung: immobilie.instandhaltung.filter(x => x.id !== m.id) })}
                            className="p-1 text-red-400 hover:text-red-600 rounded"><Trash2 size={13} /></button>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )
          })}
        </div>
      )}

    </div>
  )
}

// ─── Fahrten-Block (innerhalb Steuern-Tab) ────────────────────────────────────
const KM_PAUSCHALE = 0.30
const LEER_FAHRT = { id: null, datum: '', anlass: '', km: '', anzahl: '1' }

function FahrtenBlock({ immobilie, onSave }) {
  const [formOffen, setFormOffen] = useState(false)
  const [form, setForm] = useState(LEER_FAHRT)
  const [bearbeitungId, setBearbeitungId] = useState(null)
  const [filterJahr, setFilterJahr] = useState(String(new Date().getFullYear()))

  const alleJahre = useMemo(() => {
    const jahre = new Set((immobilie.fahrten || []).map(f => f.datum?.slice(0, 4)).filter(Boolean))
    jahre.add(String(new Date().getFullYear()))
    return [...jahre].sort((a, b) => b.localeCompare(a))
  }, [immobilie.fahrten])

  const fahrtenJahr = (immobilie.fahrten || [])
    .filter(f => f.datum?.startsWith(filterJahr))
    .sort((a, b) => b.datum.localeCompare(a.datum))

  const gesamtKm = fahrtenJahr.reduce((s, f) => s + (Number(f.km) || 0) * 2 * (Number(f.anzahl) || 1), 0)
  const absetzbar = gesamtKm * KM_PAUSCHALE

  function speichern() {
    if (!form.datum || !form.km) return
    const eintrag = { ...form, km: Number(form.km), anzahl: Number(form.anzahl) || 1, id: bearbeitungId ?? Date.now().toString() }
    const liste = bearbeitungId
      ? (immobilie.fahrten || []).map(f => f.id === bearbeitungId ? eintrag : f)
      : [...(immobilie.fahrten || []), eintrag]
    onSave({ ...immobilie, fahrten: liste })
    setForm(LEER_FAHRT); setBearbeitungId(null); setFormOffen(false)
  }

  function loeschen(id) {
    onSave({ ...immobilie, fahrten: (immobilie.fahrten || []).filter(f => f.id !== id) })
  }

  return (
    <div className="space-y-4 pt-2">
      {/* Trennlinie */}
      <div className="border-t" style={{ borderColor: 'var(--border)' }} />

      {/* Header */}
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Car size={16} className="text-brand-500" />
          <div>
            <p className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>Fahrten zur Immobilie</p>
            <p className="text-xs" style={{ color: 'var(--text-faint)' }}>0,30 €/km · Anlage V, Zeile 31</p>
          </div>
        </div>
        {alleJahre.length > 1 && (
          <select className="input w-28 text-sm" value={filterJahr} onChange={e => setFilterJahr(e.target.value)}>
            {alleJahre.map(j => <option key={j} value={j}>{j}</option>)}
          </select>
        )}
      </div>

      {/* KPI-Kacheln */}
      {fahrtenJahr.length > 0 && (
        <div className="grid grid-cols-3 gap-3">
          <div className="card text-center p-3">
            <p className="text-[10px] uppercase tracking-widest mb-1" style={{ color: 'var(--text-faint)' }}>Fahrten</p>
            <p className="text-lg font-bold" style={{ color: 'var(--text-primary)' }}>
              {fahrtenJahr.reduce((s, f) => s + (Number(f.anzahl) || 1), 0)}
            </p>
          </div>
          <div className="card text-center p-3">
            <p className="text-[10px] uppercase tracking-widest mb-1" style={{ color: 'var(--text-faint)' }}>Gesamt km</p>
            <p className="text-lg font-bold" style={{ color: 'var(--text-primary)' }}>{gesamtKm.toLocaleString('de-DE')} km</p>
          </div>
          <div className="card text-center p-3">
            <p className="text-[10px] uppercase tracking-widest mb-1" style={{ color: 'var(--text-faint)' }}>Absetzbar</p>
            <p className="text-lg font-bold text-brand-500">{euro(absetzbar)}</p>
          </div>
        </div>
      )}

      {/* Formular */}
      {!formOffen ? (
        <button className="btn-secondary text-sm" onClick={() => setFormOffen(true)}><Plus size={14} /> Fahrt eintragen</button>
      ) : (
        <div className="card space-y-4">
          <h4 className="font-serif text-base font-semibold" style={{ color: 'var(--text-primary)' }}>{bearbeitungId ? 'Bearbeiten' : 'Neue Fahrt'}</h4>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="label">Datum</label>
              <input className="input" type="date" value={form.datum} onChange={e => setForm({ ...form, datum: e.target.value })} />
            </div>
            <div>
              <label className="label">Anzahl Fahrten</label>
              <input className="input" type="number" min="1" value={form.anzahl} onChange={e => setForm({ ...form, anzahl: e.target.value })} placeholder="1" />
            </div>
            <div>
              <label className="label">Einfache Strecke (km)</label>
              <input className="input" type="number" min="0" value={form.km} onChange={e => setForm({ ...form, km: e.target.value })} placeholder="z.B. 25" />
            </div>
            <div>
              <label className="label">Absetzbar</label>
              <div className="input flex items-center" style={{ background: 'var(--bg-hover)', cursor: 'default', color: 'var(--text-muted)' }}>
                {form.km && form.anzahl ? euro((Number(form.km) || 0) * 2 * (Number(form.anzahl) || 1) * KM_PAUSCHALE) : '—'}
              </div>
            </div>
            <div className="col-span-2">
              <label className="label">Anlass</label>
              <input className="input" value={form.anlass} onChange={e => setForm({ ...form, anlass: e.target.value })} placeholder="z.B. Handwerker-Termin, Mieterübergabe…" />
            </div>
          </div>
          <div className="flex gap-2">
            <button className="btn-primary" onClick={speichern}><Check size={14} /> Speichern</button>
            <button className="btn-secondary" onClick={() => { setFormOffen(false); setForm(LEER_FAHRT); setBearbeitungId(null) }}><X size={14} /> Abbrechen</button>
          </div>
        </div>
      )}

      {/* Liste */}
      {fahrtenJahr.length === 0 ? (
        <p className="text-sm text-center py-4" style={{ color: 'var(--text-faint)' }}>Noch keine Fahrten für {filterJahr}</p>
      ) : (
        <div className="card p-0 overflow-hidden">
          <div className="px-4 py-2 border-b grid grid-cols-[90px_1fr_60px_80px_auto] gap-2 text-xs uppercase tracking-widest font-medium" style={{ background: 'var(--bg-hover)', borderColor: 'var(--border)', color: 'var(--text-faint)' }}>
            <span>Datum</span>
            <span>Anlass</span>
            <span className="text-right">km (×2)</span>
            <span className="text-right">Absetzbar</span>
            <span />
          </div>
          {fahrtenJahr.map((f, i) => {
            const kmGesamt = (Number(f.km) || 0) * 2 * (Number(f.anzahl) || 1)
            const betrag = kmGesamt * KM_PAUSCHALE
            return (
              <div key={f.id} className={`px-4 py-2.5 grid grid-cols-[90px_1fr_60px_80px_auto] gap-2 items-center hover:bg-navy-50/40 ${i < fahrtenJahr.length - 1 ? 'border-b' : ''}`} style={{ borderColor: 'var(--border)' }}>
                <span className="text-xs" style={{ color: 'var(--text-muted)' }}>{f.datum ? new Date(f.datum).toLocaleDateString('de-DE') : '—'}</span>
                <div className="min-w-0">
                  <p className="text-sm truncate" style={{ color: 'var(--text-primary)' }}>{f.anlass || '—'}</p>
                  {Number(f.anzahl) > 1 && <p className="text-[10px]" style={{ color: 'var(--text-faint)' }}>{f.anzahl}× je {f.km} km</p>}
                </div>
                <span className="text-xs text-right" style={{ color: 'var(--text-muted)' }}>{kmGesamt} km</span>
                <span className="text-sm font-semibold text-right text-brand-500">{euro(betrag)}</span>
                <div className="flex gap-1 justify-end">
                  <button onClick={() => { setForm({ ...f, km: f.km?.toString(), anzahl: f.anzahl?.toString() }); setBearbeitungId(f.id); setFormOffen(true) }}
                    className="p-1 rounded hover:bg-navy-100/60" style={{ color: 'var(--text-faint)' }}><Edit2 size={13} /></button>
                  <button onClick={() => loeschen(f.id)} className="p-1 rounded hover:bg-red-50 text-red-400"><Trash2 size={13} /></button>
                </div>
              </div>
            )
          })}
          <div className="px-4 py-3 border-t grid grid-cols-[90px_1fr_60px_80px_auto] gap-2" style={{ background: 'var(--bg-hover)', borderColor: 'var(--border)' }}>
            <span /><span className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>Gesamt {filterJahr}</span>
            <span className="text-xs text-right font-medium" style={{ color: 'var(--text-muted)' }}>{gesamtKm} km</span>
            <span className="text-base font-bold text-right text-brand-500">{euro(absetzbar)}</span>
            <span />
          </div>
        </div>
      )}
    </div>
  )
}

// ─── Steuern-Tab ──────────────────────────────────────────────────────────────
const LEER_STEUER = { id: null, steuerjahr: String(new Date().getFullYear()), betrag: '', beschreibung: 'Grundsteuer B', dokument: null }

function SteuernTab({ immobilie, onSave }) {
  const [formOffen, setFormOffen] = useState(false)
  const [form, setForm] = useState(LEER_STEUER)
  const [bearbeitungId, setBearbeitungId] = useState(null)

  const eintraege = (immobilie.steuern || []).sort((a, b) => b.steuerjahr.localeCompare(a.steuerjahr))
  const gesamt = eintraege.reduce((s, e) => s + (Number(e.betrag) || 0), 0)

  function speichern() {
    if (!form.steuerjahr || !form.betrag) return
    const eintrag = { ...form, betrag: Number(form.betrag), id: bearbeitungId ?? Date.now().toString() }
    const liste = bearbeitungId
      ? immobilie.steuern.map(e => e.id === bearbeitungId ? eintrag : e)
      : [...(immobilie.steuern || []), eintrag]
    onSave({ ...immobilie, steuern: liste })
    setForm(LEER_STEUER); setBearbeitungId(null); setFormOffen(false)
  }

  return (
    <div className="space-y-6">
      <div className="flex items-start gap-2 bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 text-sm text-amber-800">
        <AlertCircle size={15} className="shrink-0 mt-0.5 text-amber-500" />
        <span>Trage hier die jährliche Grundsteuer ein — sie wird automatisch in der Steuerübersicht berücksichtigt.</span>
      </div>

      {eintraege.length > 0 && (
        <div className="grid grid-cols-2 gap-3">
          <div className="card text-center">
            <p className="text-xs text-navy-400 uppercase tracking-widest mb-1">Einträge</p>
            <p className="text-xl font-bold text-navy-700">{eintraege.length}</p>
          </div>
          <div className="card text-center">
            <p className="text-xs text-navy-400 uppercase tracking-widest mb-1">Gesamt</p>
            <p className="text-xl font-bold text-navy-700">{euro(gesamt)}</p>
          </div>
        </div>
      )}

      {!formOffen ? (
        <button className="btn-primary" onClick={() => setFormOffen(true)}><Plus size={15} /> Grundsteuer eintragen</button>
      ) : (
        <div className="card space-y-4">
          <h3 className="font-serif text-lg font-semibold text-navy-700">{bearbeitungId ? 'Bearbeiten' : 'Neue Grundsteuer'}</h3>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="label">Steuerjahr</label>
              <input className="input" type="number" min="2000" max="2099" value={form.steuerjahr}
                onChange={e => setForm({ ...form, steuerjahr: e.target.value })} placeholder="2024" />
            </div>
            <div>
              <label className="label">Betrag (€)</label>
              <input className="input" type="number" value={form.betrag}
                onChange={e => setForm({ ...form, betrag: e.target.value })} placeholder="0" />
            </div>
            <div className="sm:col-span-2">
              <label className="label">Beschreibung</label>
              <input className="input" value={form.beschreibung}
                onChange={e => setForm({ ...form, beschreibung: e.target.value })} placeholder="z.B. Grundsteuer B" />
            </div>
          </div>
          <DokumentUpload label="Grundsteuerbescheid hochladen" dokument={form.dokument} onChange={dok => setForm({ ...form, dokument: dok })} />
          <div className="flex gap-2">
            <button className="btn-primary" onClick={speichern}><Check size={14} /> Speichern</button>
            <button className="btn-secondary" onClick={() => { setFormOffen(false); setForm(LEER_STEUER); setBearbeitungId(null) }}><X size={14} /> Abbrechen</button>
          </div>
        </div>
      )}

      {eintraege.length === 0 ? (
        <div className="card text-center py-8 border-dashed">
          <Euro size={32} className="mx-auto mb-2 text-navy-300" />
          <p className="font-serif text-lg text-navy-600 mb-1">Noch keine Grundsteuer eingetragen</p>
          <p className="text-sm text-navy-400">Füge die jährlichen Grundsteuerbeträge hinzu.</p>
        </div>
      ) : (
        <div className="card p-0 overflow-hidden">
          <div className="px-4 py-2 border-b grid grid-cols-[80px_1fr_auto] gap-3 text-xs text-navy-400 uppercase tracking-widest font-medium" style={{ background: 'var(--bg-hover)', borderColor: 'var(--border)' }}>
            <span>Jahr</span>
            <span>Beschreibung</span>
            <span className="text-right">Betrag</span>
          </div>
          {eintraege.map((e, i) => (
            <div key={e.id}
              className={`px-4 py-3 grid grid-cols-[80px_1fr_auto] gap-3 items-center hover:bg-navy-50/40 ${i < eintraege.length - 1 ? 'border-b border-navy-50' : ''}`}>
              <span className="text-sm font-semibold text-navy-700">{e.steuerjahr}</span>
              <div className="min-w-0">
                <p className="text-sm text-navy-700">{e.beschreibung || '—'}</p>
                {e.dokument?.pfad && (
                  <button onClick={() => oeffneDatei(e.dokument.pfad)}
                    className="flex items-center gap-1 text-xs text-brand-500 hover:text-brand-600 mt-0.5">
                    <FileText size={11} /> {e.dokument.name}
                  </button>
                )}
                {e.dokument && !e.dokument.pfad && e.dokument._fileName && (
                  <span className="flex items-center gap-1 text-xs text-navy-400 mt-0.5"><FileText size={11} /> {e.dokument._fileName} (alte Version, nicht mehr verfügbar)</span>
                )}
              </div>
              <div className="text-right shrink-0">
                <p className="text-sm font-bold text-navy-700">{euro(e.betrag)}</p>
                <div className="flex gap-1 justify-end mt-1">
                  <button onClick={() => { setForm({ ...e, betrag: e.betrag?.toString() || '' }); setBearbeitungId(e.id); setFormOffen(true) }}
                    className="p-1 text-navy-400 hover:text-navy-700 rounded"><Edit2 size={13} /></button>
                  <button onClick={() => onSave({ ...immobilie, steuern: immobilie.steuern.filter(x => x.id !== e.id) })}
                    className="p-1 text-red-400 hover:text-red-600 rounded"><Trash2 size={13} /></button>
                </div>
              </div>
            </div>
          ))}
          <div className="px-4 py-3 bg-navy-50 border-t border-navy-200 grid grid-cols-[80px_1fr_auto] gap-3">
            <span />
            <span className="text-sm font-semibold text-navy-700">Gesamt</span>
            <span className="text-base font-bold text-navy-700 text-right">{euro(gesamt)}</span>
          </div>
        </div>
      )}

      <FahrtenBlock immobilie={immobilie} onSave={onSave} />
    </div>
  )
}

// ─── Eigentümerversammlungen-Tab ──────────────────────────────────────────────
const LEER_PROTOKOLL = { id: null, datum: '', titel: '', beschluesse: '', dokument: null }

function EigentuemerTab({ immobilie, onSave }) {
  const [formOffen, setFormOffen] = useState(false)
  const [form, setForm] = useState(LEER_PROTOKOLL)
  const [bearbeitungId, setBearbeitungId] = useState(null)
  const [aufgeklappt, setAufgeklappt] = useState(null)

  const protokolle = (immobilie.eigentuemerversammlungen || [])
    .sort((a, b) => b.datum.localeCompare(a.datum))

  function speichern() {
    if (!form.datum || !form.titel) return
    const eintrag = { ...form, id: bearbeitungId ?? Date.now().toString() }
    const liste = bearbeitungId
      ? protokolle.map(p => p.id === bearbeitungId ? eintrag : p)
      : [...protokolle, eintrag]
    onSave({ ...immobilie, eigentuemerversammlungen: liste })
    setForm(LEER_PROTOKOLL)
    setBearbeitungId(null)
    setFormOffen(false)
  }

  function bearbeiten(p) {
    setForm({ ...p })
    setBearbeitungId(p.id)
    setFormOffen(true)
    setAufgeklappt(null)
  }

  function loeschen(id) {
    if (!window.confirm('Protokoll wirklich löschen?')) return
    onSave({ ...immobilie, eigentuemerversammlungen: protokolle.filter(p => p.id !== id) })
    if (aufgeklappt === id) setAufgeklappt(null)
  }

  const jahre = [...new Set(protokolle.map(p => p.datum?.slice(0, 4)).filter(Boolean))].sort((a, b) => b - a)

  return (
    <div className="space-y-6">
      <div className="flex items-start gap-2 bg-brand-500/10 border border-brand-500/20 rounded-xl px-4 py-3 text-sm text-brand-600">
        <Users size={15} className="shrink-0 mt-0.5" />
        <span>Protokolle der Eigentümerversammlungen — immer griffbereit, geordnet nach Jahr.</span>
      </div>

      {!formOffen ? (
        <button className="btn-primary" onClick={() => { setBearbeitungId(null); setForm(LEER_PROTOKOLL); setFormOffen(true) }}>
          <Plus size={15} /> Protokoll hinzufügen
        </button>
      ) : (
        <div className="card border-brand-400 space-y-4">
          <h3 className="font-serif text-lg font-semibold text-navy-700">
            {bearbeitungId ? 'Protokoll bearbeiten' : 'Neues Protokoll'}
          </h3>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="label">Datum der Versammlung</label>
              <input className="input" type="date" value={form.datum}
                onChange={e => setForm({ ...form, datum: e.target.value })} />
            </div>
            <div>
              <label className="label">Titel / Bezeichnung</label>
              <input className="input" value={form.titel}
                onChange={e => setForm({ ...form, titel: e.target.value })}
                placeholder="z.B. Jahresversammlung 2025" />
            </div>
            <div className="sm:col-span-2">
              <label className="label">Beschlüsse / Notizen</label>
              <textarea
                className="input h-auto"
                rows={4}
                value={form.beschluesse}
                onChange={e => setForm({ ...form, beschluesse: e.target.value })}
                placeholder="Wichtige Beschlüsse, Themen, Abstimmungsergebnisse..."
                style={{ resize: 'vertical' }}
              />
            </div>
          </div>
          <DokumentUpload
            label="Protokoll hochladen (PDF)"
            dokument={form.dokument}
            onChange={dok => setForm({ ...form, dokument: dok })}
          />
          <div className="flex gap-2">
            <button className="btn-primary" onClick={speichern}><Check size={14} /> Speichern</button>
            <button className="btn-secondary" onClick={() => { setFormOffen(false); setForm(LEER_PROTOKOLL); setBearbeitungId(null) }}>
              <X size={14} /> Abbrechen
            </button>
          </div>
        </div>
      )}

      {protokolle.length === 0 ? (
        <div className="card text-center py-8 border-dashed">
          <Users size={32} className="mx-auto mb-2 text-navy-300" />
          <p className="font-serif text-lg text-navy-600 mb-1">Noch keine Protokolle</p>
          <p className="text-sm text-navy-400">Füge das erste Protokoll einer Eigentümerversammlung hinzu.</p>
        </div>
      ) : (
        <div className="space-y-6">
          {jahre.map(jahr => {
            const eintraege = protokolle.filter(p => p.datum?.startsWith(jahr))
            return (
              <div key={jahr}>
                <p className="text-xs text-navy-400 uppercase tracking-widest font-semibold mb-3">
                  {jahr} · {eintraege.length} {eintraege.length === 1 ? 'Versammlung' : 'Versammlungen'}
                </p>
                <div className="space-y-2">
                  {eintraege.map(p => {
                    const offen = aufgeklappt === p.id
                    return (
                      <div key={p.id} className="card p-0 overflow-hidden">
                        {/* Kopfzeile */}
                        <button
                          onClick={() => setAufgeklappt(offen ? null : p.id)}
                          className="w-full flex items-center gap-3 px-4 py-3 hover:bg-navy-50/50 transition-colors text-left"
                        >
                          <div className="w-8 h-8 rounded-lg bg-brand-500/10 flex items-center justify-center shrink-0">
                            <StickyNote size={14} className="text-brand-500" />
                          </div>
                          <div className="flex-1 min-w-0">
                            <p className="text-sm font-semibold text-navy-700 truncate">{p.titel}</p>
                            <p className="text-xs text-navy-400">{datumDE(p.datum)}</p>
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            {p.dokument && (
                              <span className="text-xs text-brand-500 flex items-center gap-1">
                                <FileText size={12} /> PDF
                              </span>
                            )}
                            {offen ? <ChevronUp size={15} className="text-navy-400" /> : <ChevronDown size={15} className="text-navy-400" />}
                          </div>
                        </button>

                        {/* Ausgeklappter Inhalt */}
                        {offen && (
                          <div className="border-t border-navy-50 px-4 py-4 space-y-4 bg-navy-50/30">
                            {p.beschluesse && (
                              <div>
                                <p className="text-xs text-navy-400 uppercase tracking-widest mb-2">Beschlüsse / Notizen</p>
                                <p className="text-sm text-navy-700 whitespace-pre-wrap leading-relaxed">{p.beschluesse}</p>
                              </div>
                            )}
                            {p.dokument && (
                              <div>
                                <p className="text-xs text-navy-400 uppercase tracking-widest mb-2">Protokoll-Dokument</p>
                                <button
                                  onClick={() => oeffneDatei(p.dokument.pfad)}
                                  className="flex items-center gap-2 p-2.5 bg-white border border-navy-200 rounded-xl text-sm hover:border-brand-400 transition-colors"
                                >
                                  <FileText size={15} className="text-brand-500" />
                                  <span className="text-navy-700 font-medium truncate">{p.dokument.name}</span>
                                  <span className="text-brand-500 text-xs ml-auto shrink-0">Öffnen</span>
                                </button>
                              </div>
                            )}
                            <div className="flex gap-2 pt-1">
                              <button onClick={() => bearbeiten(p)}
                                className="flex items-center gap-1.5 text-xs text-navy-500 hover:text-navy-700 font-medium">
                                <Edit2 size={12} /> Bearbeiten
                              </button>
                              <button onClick={() => loeschen(p.id)}
                                className="flex items-center gap-1.5 text-xs text-red-400 hover:text-red-600 font-medium ml-2">
                                <Trash2 size={12} /> Löschen
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

// ─── Dokumente Tab ────────────────────────────────────────────────────────────
const DOKUMENT_KATEGORIEN = [
  'Energieausweis',
  'Grundriss',
  'Kaufvertrag',
  'Grundbuchauszug',
  'Teilungserklärung',
  'Hausordnung',
  'Versicherungspolice',
  'Nebenkostenabrechnung',
  'Protokoll ETV',
  'Sonstiges',
]

function DokumenteTab({ immobilie, onSave }) {
  const dokumente = immobilie.dokumente || []
  const [form, setForm] = useState({ bezeichnung: '', kategorie: '', datei: null })
  const [formOffen, setFormOffen] = useState(false)
  const [hochladen, setHochladen] = useState(false)
  const [fehler, setFehler] = useState('')
  const fileRef = useRef(null)

  async function dateiGewaehlt(file) {
    if (!file) return
    setFehler(''); setHochladen(true)
    try {
      const meta = await hochladenDatei(file)
      setForm(f => ({ ...f, datei: meta, bezeichnung: f.bezeichnung || meta.name.replace(/\.[^.]+$/, '') }))
    } catch (err) {
      setFehler('Hochladen fehlgeschlagen: ' + (err.message || err))
    } finally {
      setHochladen(false)
    }
  }

  function hinzufuegen() {
    if (!form.bezeichnung.trim() && !form.datei) return
    const neu = {
      id: Date.now().toString(),
      bezeichnung: form.bezeichnung || form.datei?.name || '',
      kategorie: form.kategorie || 'Sonstiges',
      datei: form.datei || null,
      datum: new Date().toISOString().slice(0, 10),
    }
    onSave({ ...immobilie, dokumente: [...dokumente, neu] })
    setForm({ bezeichnung: '', kategorie: '', datei: null })
    setFormOffen(false)
  }

  async function loeschen(id) {
    const dok = dokumente.find(d => d.id === id)
    if (dok?.datei?.pfad) await loescheDatei(dok.datei.pfad)
    onSave({ ...immobilie, dokumente: dokumente.filter(d => d.id !== id) })
  }

  function oeffnen(dok) {
    if (dok.datei?.pfad) oeffneDatei(dok.datei.pfad)
  }

  const nachKat = DOKUMENT_KATEGORIEN.filter(k => dokumente.some(d => d.kategorie === k))
  const sonstige = dokumente.filter(d => !DOKUMENT_KATEGORIEN.includes(d.kategorie) || d.kategorie === 'Sonstiges')

  const kategorienMitEintraegen = [
    ...DOKUMENT_KATEGORIEN.filter(k => k !== 'Sonstiges' && dokumente.some(d => d.kategorie === k)),
    ...(sonstige.length > 0 ? ['Sonstiges'] : []),
  ]

  const eintraegeJeKat = (kat) =>
    kat === 'Sonstiges'
      ? dokumente.filter(d => d.kategorie === 'Sonstiges' || !DOKUMENT_KATEGORIEN.includes(d.kategorie))
      : dokumente.filter(d => d.kategorie === kat)

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between">
        <div>
          <p className="text-xs font-semibold text-navy-600 uppercase tracking-widest">Allgemeine Unterlagen</p>
          <p className="text-xs text-navy-400 mt-0.5">{dokumente.length} Dokument{dokumente.length !== 1 ? 'e' : ''}</p>
        </div>
        {!formOffen && (
          <button className="btn-primary" onClick={() => setFormOffen(true)}>
            <Plus size={14} /> Dokument
          </button>
        )}
      </div>

      {formOffen && (
        <div className="card space-y-4">
          <h3 className="font-serif text-base font-semibold text-navy-700">Dokument hinzufügen</h3>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="label">Bezeichnung</label>
              <input className="input" placeholder="z.B. Energieausweis 2023"
                value={form.bezeichnung}
                onChange={e => setForm({ ...form, bezeichnung: e.target.value })} />
            </div>
            <div>
              <label className="label">Kategorie</label>
              <select className="input" value={form.kategorie}
                onChange={e => setForm({ ...form, kategorie: e.target.value })}>
                <option value="">Bitte wählen…</option>
                {DOKUMENT_KATEGORIEN.map(k => <option key={k} value={k}>{k}</option>)}
              </select>
            </div>
          </div>
          <div>
            <label className="label">Datei</label>
            <div
              className="rounded-xl border-2 border-dashed flex flex-col items-center justify-center py-6 cursor-pointer transition-colors hover:border-brand-400"
              style={{ borderColor: form.datei ? '#2e6b52' : 'var(--border)', background: form.datei ? 'var(--hint-info-bg)' : 'var(--bg-hover)' }}
              onClick={() => !hochladen && fileRef.current?.click()}
            >
              {hochladen ? (
                <p className="text-sm text-navy-500">Wird hochgeladen…</p>
              ) : form.datei ? (
                <>
                  <FileText size={22} className="text-brand-500 mb-1.5" />
                  <p className="text-sm font-medium text-brand-700">{form.datei.name}</p>
                </>
              ) : (
                <>
                  <Upload size={22} className="text-navy-300 mb-1.5" />
                  <p className="text-sm text-navy-500">Datei auswählen</p>
                  <p className="text-xs text-navy-400 mt-0.5">PDF, JPG, PNG, …</p>
                </>
              )}
            </div>
            <input ref={fileRef} type="file" className="hidden"
              onChange={e => { if (e.target.files[0]) dateiGewaehlt(e.target.files[0]); e.target.value = '' }} />
            {fehler && <p className="text-xs text-red-500 mt-1">{fehler}</p>}
          </div>
          <div className="flex gap-2">
            <button className="btn-primary" onClick={hinzufuegen} disabled={hochladen || (!form.bezeichnung.trim() && !form.datei)}>
              <Check size={14} /> Speichern
            </button>
            <button className="btn-secondary" onClick={() => { setForm({ bezeichnung: '', kategorie: '', datei: null }); setFormOffen(false) }}>
              <X size={14} /> Abbrechen
            </button>
          </div>
        </div>
      )}

      {dokumente.length === 0 && !formOffen && (
        <div className="card text-center py-10 border-dashed">
          <FileText size={32} className="mx-auto mb-3 text-navy-200" />
          <p className="font-serif text-base text-navy-600 mb-1">Noch keine Unterlagen</p>
          <p className="text-xs text-navy-400">Lege Dokumente wie Energieausweis, Grundriss oder Kaufvertrag ab.</p>
        </div>
      )}

      {kategorienMitEintraegen.map(kat => (
        <div key={kat} className="space-y-2">
          <p className="text-[10px] font-semibold text-navy-400 uppercase tracking-widest">{kat}</p>
          <div className="card p-0 overflow-hidden">
            {eintraegeJeKat(kat).map((dok, i, arr) => (
              <div key={dok.id}
                className={`px-4 py-3 flex items-center gap-3 ${i < arr.length - 1 ? 'border-b' : ''}`}
                style={{ borderColor: '#f0e8dc' }}>
                <FileText size={16} className="text-brand-500 shrink-0" />
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium text-navy-700 truncate">{dok.bezeichnung}</p>
                  <p className="text-xs text-navy-400">{dok.datum}</p>
                </div>
                <div className="flex gap-1 shrink-0">
                  {dok.datei?.pfad && (
                    <button onClick={() => oeffnen(dok)}
                      className="p-1.5 text-brand-500 hover:text-brand-600 rounded" title="Öffnen">
                      <Download size={14} />
                    </button>
                  )}
                  {dok.datei && !dok.datei.pfad && dok.datei._fileName && (
                    <span className="text-xs text-navy-400 flex items-center gap-1 px-1.5">
                      <FileText size={11} /> {dok.datei._fileName} (alte Version, nicht mehr verfügbar)
                    </span>
                  )}
                  <button onClick={() => loeschen(dok.id)}
                    className="p-1.5 text-red-400 hover:text-red-600 rounded">
                    <Trash2 size={14} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}

// ─── Wirtschaftspläne-Tab ─────────────────────────────────────────────────────
const LEER_WIRTSCHAFTSPLAN = { id: null, jahr: String(new Date().getFullYear()), typ: 'jahresabrechnung', betrag: '', beschreibung: '', dokument: null }

function WirtschaftsplaeneTab({ immobilie, onSave }) {
  const [formOffen, setFormOffen] = useState(false)
  const [form, setForm] = useState(LEER_WIRTSCHAFTSPLAN)
  const [bearbeitungId, setBearbeitungId] = useState(null)

  const eintraege = (immobilie.wirtschaftsplaene || []).sort((a, b) => b.jahr.localeCompare(a.jahr))

  function speichern() {
    if (!form.jahr) return
    const eintrag = { ...form, betrag: Number(form.betrag) || 0, id: bearbeitungId ?? Date.now().toString() }
    const liste = bearbeitungId
      ? immobilie.wirtschaftsplaene.map(e => e.id === bearbeitungId ? eintrag : e)
      : [...(immobilie.wirtschaftsplaene || []), eintrag]
    onSave({ ...immobilie, wirtschaftsplaene: liste })
    setForm(LEER_WIRTSCHAFTSPLAN); setBearbeitungId(null); setFormOffen(false)
  }

  function loeschen(id) {
    onSave({ ...immobilie, wirtschaftsplaene: immobilie.wirtschaftsplaene.filter(x => x.id !== id) })
  }

  const TYP_LABEL = { wirtschaftsplan: 'Wirtschaftsplan', jahresabrechnung: 'Jahresabrechnung' }

  return (
    <div className="space-y-6">
      <div className="flex items-start gap-2 bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 text-sm text-amber-800">
        <AlertCircle size={15} className="shrink-0 mt-0.5 text-amber-500" />
        <div className="space-y-1.5">
          <p className="font-medium">Steuerlich absetzbar bei Vermietung:</p>
          <ul className="list-disc pl-4 space-y-0.5">
            <li>Verwaltungskosten (Hausverwaltung)</li>
            <li>Instandhaltungsrücklage – nur soweit sie tatsächlich für Erhaltungsmaßnahmen verausgabt wurde</li>
            <li>Betriebskosten, die nicht auf Mieter umgelegt werden können</li>
            <li>Versicherungs- und Grundsteueranteile aus der Abrechnung</li>
          </ul>
          <p className="text-xs opacity-80">Nicht abzugsfähig sind reine Rücklagenzuführungen ohne Mittelverwendung. Im Zweifel mit Steuerberater prüfen.</p>
        </div>
      </div>

      {eintraege.length > 0 && (
        <div className="grid grid-cols-2 gap-3">
          <div className="card text-center">
            <p className="text-xs text-navy-400 uppercase tracking-widest mb-1">Einträge</p>
            <p className="text-xl font-bold text-navy-700">{eintraege.length}</p>
          </div>
          <div className="card text-center">
            <p className="text-xs text-navy-400 uppercase tracking-widest mb-1">Summe</p>
            <p className="text-xl font-bold text-navy-700">{euro(eintraege.reduce((s, e) => s + (Number(e.betrag) || 0), 0))}</p>
          </div>
        </div>
      )}

      {!formOffen ? (
        <button className="btn-primary" onClick={() => setFormOffen(true)}><Plus size={15} /> Eintrag hinzufügen</button>
      ) : (
        <div className="card space-y-4">
          <h3 className="font-serif text-lg font-semibold text-navy-700">{bearbeitungId ? 'Bearbeiten' : 'Neuer Eintrag'}</h3>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="label">Jahr</label>
              <input className="input" type="number" min="2000" max="2099" value={form.jahr}
                onChange={e => setForm({ ...form, jahr: e.target.value })} placeholder="2024" />
            </div>
            <div>
              <label className="label">Art</label>
              <select className="input" value={form.typ} onChange={e => setForm({ ...form, typ: e.target.value })}>
                <option value="wirtschaftsplan">Wirtschaftsplan</option>
                <option value="jahresabrechnung">Jahresabrechnung</option>
              </select>
            </div>
            <div>
              <label className="label">Betrag (€) <span className="text-navy-400 font-normal normal-case">Nachzahlung/Guthaben</span></label>
              <input className="input" type="number" value={form.betrag}
                onChange={e => setForm({ ...form, betrag: e.target.value })} placeholder="0" />
            </div>
            <div>
              <label className="label">Beschreibung</label>
              <input className="input" value={form.beschreibung}
                onChange={e => setForm({ ...form, beschreibung: e.target.value })} placeholder="z.B. Jahresabrechnung 2024" />
            </div>
          </div>
          <DokumentUpload label="Dokument hochladen" dokument={form.dokument} onChange={dok => setForm({ ...form, dokument: dok })} />
          <div className="flex gap-2">
            <button className="btn-primary" onClick={speichern}><Check size={14} /> Speichern</button>
            <button className="btn-secondary" onClick={() => { setFormOffen(false); setForm(LEER_WIRTSCHAFTSPLAN); setBearbeitungId(null) }}><X size={14} /> Abbrechen</button>
          </div>
        </div>
      )}

      {eintraege.length === 0 ? (
        <div className="card text-center py-8 border-dashed">
          <FileText size={32} className="mx-auto mb-2 text-navy-300" />
          <p className="font-serif text-lg text-navy-600 mb-1">Noch keine Wirtschaftspläne</p>
          <p className="text-sm text-navy-400">Erfasse Wirtschaftspläne und Jahresabrechnungen.</p>
        </div>
      ) : (
        <div className="card p-0 overflow-hidden">
          {eintraege.map((e, i) => (
            <div key={e.id}
              className={`px-4 py-3 flex items-start gap-3 hover:bg-navy-50/40 ${i < eintraege.length - 1 ? 'border-b border-navy-50' : ''}`}>
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-xs bg-navy-100 text-navy-600 px-2 py-0.5 rounded-full">{TYP_LABEL[e.typ] || e.typ}</span>
                  <span className="text-xs text-navy-400">{e.jahr}</span>
                </div>
                <p className="text-sm font-medium text-navy-700 mt-1">{e.beschreibung || '—'}</p>
                {e.dokument?.pfad && (
                  <button onClick={() => oeffneDatei(e.dokument.pfad)}
                    className="flex items-center gap-1 text-xs text-brand-500 hover:text-brand-600 mt-1">
                    <FileText size={12} /> {e.dokument.name}
                  </button>
                )}
                {e.dokument && !e.dokument.pfad && e.dokument._fileName && (
                  <span className="flex items-center gap-1 text-xs text-navy-400 mt-1"><FileText size={11} /> {e.dokument._fileName} (alte Version, nicht mehr verfügbar)</span>
                )}
              </div>
              <div className="text-right shrink-0">
                <p className="text-sm font-bold text-navy-700">{e.betrag ? euro(e.betrag) : '—'}</p>
                <div className="flex gap-1 justify-end mt-1">
                  <button onClick={() => { setForm({ ...e, betrag: e.betrag?.toString() || '' }); setBearbeitungId(e.id); setFormOffen(true) }}
                    className="p-1 text-navy-400 hover:text-navy-700 rounded"><Edit2 size={13} /></button>
                  <button onClick={() => loeschen(e.id)} className="p-1 text-red-400 hover:text-red-600 rounded"><Trash2 size={13} /></button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

// ─── Detailansicht ────────────────────────────────────────────────────────────
const ADMIN_EMAIL = 'nicolai.amato@gmx.ch'

const TABS = [
  { id: 'uebersicht',        label: 'Übersicht',              icon: Home },
  { id: 'dokumente',         label: 'Unterlagen zur Immobilie', icon: FileText },
  { id: 'mieter',            label: 'Mieter',                 icon: User },
  { id: 'finanzierung',      label: 'Finanzierung',           icon: Landmark },
  { id: 'instandhaltung',    label: 'Instandhaltung',         icon: Wrench },
  { id: 'wirtschaftsplaene', label: 'Wirtschaftspläne',       icon: Calculator },
  { id: 'steuern',           label: 'Steuern',                icon: Euro },
  { id: 'eigentuemerversamm', label: 'Versammlungen',         icon: Users },
]

// ─── PDF-Generierung NK-Abrechnung (DIN 5008, einseitig optimiert) ─────────────
function generiereNkPdf(abrechnung, immobilie) {
  const doc = new jsPDF({ unit: 'mm', format: 'a4' })
  const fmt = (n) => Number(n).toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' €'
  const W = 210, ML = 20, MR = 193, TW = MR - ML

  const istNach = abrechnung.ist_nachzahlung
  const positionen = (abrechnung.positionen || []).filter(p => p.umlagefaehig && Number(p.anteil_mieter) > 0)
  const objektAdresse = abrechnung.objekt || immobilie?.adresse || ''

  // ── Absenderzeile ──
  doc.setFont('helvetica', 'normal'); doc.setFontSize(6.5); doc.setTextColor(120, 120, 120)
  doc.text(([immobilie?.name, immobilie?.adresse].filter(Boolean).join(' · ')) || 'Eigentümer', ML, 18)
  doc.setDrawColor(190, 190, 190); doc.line(ML, 19.5, MR, 19.5)

  // ── Empfänger (links) + Datum (rechts) ──
  doc.setFont('helvetica', 'bold'); doc.setFontSize(9.5); doc.setTextColor(20, 20, 20)
  doc.text(abrechnung.mieter_name || 'Mieter', ML, 28)
  doc.setFont('helvetica', 'normal'); doc.setFontSize(9); doc.setTextColor(60, 60, 60)
  if (objektAdresse) doc.text(objektAdresse, ML, 33.5)
  doc.setFontSize(9); doc.setTextColor(60, 60, 60)
  doc.text(new Date().toLocaleDateString('de-DE', { day: '2-digit', month: 'long', year: 'numeric' }), MR, 28, { align: 'right' })

  // ── Betreff ──
  doc.setFont('helvetica', 'bold'); doc.setFontSize(10.5); doc.setTextColor(20, 20, 20)
  doc.text(`Betriebskostenabrechnung ${abrechnung.abrechnungsjahr}`, ML, 43)
  doc.setFont('helvetica', 'normal'); doc.setFontSize(8); doc.setTextColor(100, 100, 100)
  doc.text(`Mietobjekt: ${objektAdresse}`, ML, 48)

  // ── Anrede ──
  doc.setFont('helvetica', 'normal'); doc.setFontSize(9.5); doc.setTextColor(20, 20, 20)
  const nachname = (abrechnung.mieter_name || '').split(' ').pop()
  const anredeMieter = abrechnung.mieter_anrede
  const anredeText = anredeMieter
    ? `Sehr geehrte${anredeMieter === 'Herr' ? 'r' : ''} ${anredeMieter} ${nachname},`
    : `Sehr geehrte/r ${nachname},`
  doc.text(anredeText, ML, 55)

  // ── Intro (1 Zeile kompakt) ──
  doc.setFontSize(8.5); doc.setTextColor(60, 60, 60)
  const intro = `hiermit erhalten Sie Ihre Betriebskostenabrechnung für das Jahr ${abrechnung.abrechnungsjahr} gemäß § 556 BGB i.V.m. BetrKV.`
  doc.text(doc.splitTextToSize(intro, TW), ML, 60.5)

  let y = 67

  // ── Tabellenkopf ──
  doc.setFillColor(46, 107, 82); doc.rect(ML, y, TW, 6.5, 'F')
  doc.setFont('helvetica', 'bold'); doc.setFontSize(8); doc.setTextColor(255, 255, 255)
  doc.text('Kostenposition', ML + 2, y + 4.3)
  doc.text('Gesamtkosten', MR - 38, y + 4.3, { align: 'right' })
  doc.text('Ihr Anteil', MR, y + 4.3, { align: 'right' })
  y += 6.5

  // ── Tabellenzeilen ──
  doc.setFont('helvetica', 'normal'); doc.setFontSize(8)
  positionen.forEach((p, i) => {
    const rowH = 5.2
    if (i % 2 === 0) { doc.setFillColor(248, 246, 242); doc.rect(ML, y, TW, rowH, 'F') }
    doc.setTextColor(25, 25, 25)
    doc.text(p.name, ML + 2, y + 3.6)
    doc.setTextColor(90, 90, 90)
    doc.text(fmt(p.gesamtbetrag), MR - 38, y + 3.6, { align: 'right' })
    doc.setTextColor(25, 25, 25); doc.setFont('helvetica', 'bold')
    doc.text(fmt(p.anteil_mieter), MR, y + 3.6, { align: 'right' })
    doc.setFont('helvetica', 'normal')
    doc.setDrawColor(232, 226, 216); doc.line(ML, y + rowH, MR, y + rowH)
    y += rowH
  })

  // ── Summenzeile ──
  doc.setFillColor(237, 230, 216); doc.rect(ML, y, TW, 7, 'F')
  doc.setFont('helvetica', 'bold'); doc.setFontSize(8.5); doc.setTextColor(25, 25, 25)
  doc.text('Summe umlagefähige Betriebskosten', ML + 2, y + 4.8)
  doc.text(fmt(abrechnung.anteil_mieter_gesamt), MR, y + 4.8, { align: 'right' })
  y += 11

  // ── Vorauszahlungen / Anteil ──
  doc.setFont('helvetica', 'normal'); doc.setFontSize(9); doc.setTextColor(60, 60, 60)
  doc.text('Geleistete Vorauszahlungen:', ML, y)
  doc.setFont('helvetica', 'bold'); doc.text(fmt(abrechnung.vorauszahlungen), MR, y, { align: 'right' }); y += 5
  doc.setFont('helvetica', 'normal')
  doc.text('Tatsächliche Betriebskosten (Ihr Anteil):', ML, y)
  doc.setFont('helvetica', 'bold'); doc.text(fmt(abrechnung.anteil_mieter_gesamt), MR, y, { align: 'right' }); y += 2
  doc.setDrawColor(120, 120, 120); doc.line(ML, y, MR, y); y += 5

  // ── Ergebnis-Box ──
  const boxColor = istNach ? [254, 226, 226] : [220, 252, 231]
  const saldoColor = istNach ? [153, 27, 27] : [21, 128, 61]
  doc.setFillColor(...boxColor); doc.roundedRect(ML, y, TW, 10, 2, 2, 'F')
  doc.setFont('helvetica', 'bold'); doc.setFontSize(10); doc.setTextColor(...saldoColor)
  doc.text(istNach ? 'Nachzahlung fällig:' : 'Guthaben für Sie:', ML + 3, y + 6.8)
  doc.setFontSize(12); doc.text(fmt(Math.abs(abrechnung.saldo)), MR - 2, y + 6.8, { align: 'right' })
  y += 14

  // ── Zahlungshinweis ──
  doc.setFont('helvetica', 'normal'); doc.setFontSize(8.5); doc.setTextColor(50, 50, 50)
  const zahlText = istNach
    ? `Bitte überweisen Sie ${fmt(Math.abs(abrechnung.saldo))} innerhalb von 30 Tagen auf das Ihnen bekannte Konto.`
    : `Das Guthaben von ${fmt(Math.abs(abrechnung.saldo))} wird Ihnen innerhalb von 30 Tagen zurückerstattet bzw. mit der nächsten Mietzahlung verrechnet.`
  doc.text(doc.splitTextToSize(zahlText, TW), ML, y); y += 10

  // ── Grußformel + Unterschrift ──
  doc.setFont('helvetica', 'normal'); doc.setFontSize(9.5); doc.setTextColor(20, 20, 20)
  doc.text('Mit freundlichen Grüßen', ML, y); y += 12
  doc.setDrawColor(160, 160, 160); doc.line(ML, y, ML + 55, y); y += 4
  doc.setFontSize(8); doc.setTextColor(90, 90, 90)
  doc.text(immobilie?.name || 'Eigentümer', ML, y); y += 3.5
  if (immobilie?.adresse) doc.text(immobilie.adresse, ML, y)

  // ── Footer ──
  doc.setDrawColor(210, 205, 195); doc.line(ML, 287, MR, 287)
  doc.setFont('helvetica', 'normal'); doc.setFontSize(7); doc.setTextColor(160, 160, 160)
  doc.text(`Betriebskostenabrechnung ${abrechnung.abrechnungsjahr} · ${abrechnung.mieter_name}`, ML, 291)
  doc.text('Seite 1 von 1', MR, 291, { align: 'right' })

  return doc
}

// ─── Nebenkostenabrechnung Tab ─────────────────────────────────────────────────
function NebenkostenabrechnungTab({ immobilie, onSave }) {
  const aktuellesJahr = new Date().getFullYear()
  const [jahr, setJahr] = useState(String(aktuellesJahr - 1))
  const [ausgewaehlteMieterId, setAusgewaehlteMieterId] = useState(
    (immobilie.mieter || []).find(m => !m.mietende || new Date(m.mietende) >= new Date())?.id || ''
  )
  const [pfad, setPfad] = useState('')
  const [laedt, setLaedt] = useState(false)
  const [fehler, setFehler] = useState(null)
  // Gespeicherte Abrechnung aus Immobilien-Datensatz laden
  const [abrechnung, setAbrechnung] = useState(immobilie.nk_abrechnungen?.[String(aktuellesJahr - 1)] || null)
  const fileRef = useRef(null)

  const mieterListe = (immobilie.mieter || [])
  const mieter = mieterListe.find(m => m.id === ausgewaehlteMieterId)
  const grundsteuer = (immobilie.steuern || []).find(s => String(s.steuerjahr) === jahr)

  // Wirtschaftspläne mit hochgeladener Jahresabrechnung
  const jahresabrechnungen = (immobilie.wirtschaftsplaene || []).filter(w => w.dokument?.pfad)

  // Automatisch erste Jahresabrechnung vorselektieren wenn noch keine gewählt
  const aktiverPfad = pfad || jahresabrechnungen[0]?.dokument?.pfad || ''

  async function uploadUndAnalysieren(file) {
    setLaedt(true); setFehler(null)
    try {
      const { data: { session } } = await supabase.auth.getSession()
      const userId = session?.user?.id
      const dateiPfad = `${userId}/${Date.now()}-${file.name}`
      const { error: upErr } = await supabase.storage.from('dokumente').upload(dateiPfad, file)
      if (upErr) throw new Error(upErr.message)
      await analysieren(dateiPfad)
    } catch (e) { setFehler(e.message); setLaedt(false) }
  }

  async function analysieren(dokumentPfad) {
    setLaedt(true); setFehler(null)
    try {
      const { data: { session } } = await supabase.auth.getSession()
      const userId = session?.user?.id

      const res = await fetch(
        'https://ygcmfrwgailmjanoyozm.supabase.co/functions/v1/nebenkostenabrechnung',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session?.access_token}` },
          body: JSON.stringify({
            pfad: dokumentPfad,
            mieter: mieter || {},
            grundsteuer_betrag: Number(grundsteuer?.betrag) || 0,
            abrechnungsjahr: Number(jahr),
            wohnflaeche_mieter: Number(immobilie.flaeche) || null,
          }),
        }
      )
      const json = await res.json()
      if (!res.ok) throw new Error(json.error || 'Fehler')
      const result = { ...json.abrechnung, mieter_anrede: mieter?.anrede || '' }
      setAbrechnung(result)

      // PDF generieren und in Supabase Storage speichern (überschreibt vorhandene)
      const doc = generiereNkPdf(result, immobilie)
      const pdfBlob = doc.output('blob')
      const pdfPfad = `${userId}/nk-abrechnung-${immobilie.id}-${jahr}.pdf`
      await supabase.storage.from('dokumente').remove([pdfPfad])
      await supabase.storage.from('dokumente').upload(pdfPfad, pdfBlob, { contentType: 'application/pdf' })

      // Abrechnung + PDF-Pfad im Immobilien-Datensatz speichern
      const neuNkAbrechnungen = { ...(immobilie.nk_abrechnungen || {}), [jahr]: { ...result, pdf_pfad: pdfPfad } }
      onSave({ ...immobilie, nk_abrechnungen: neuNkAbrechnungen })
    } catch (e) { setFehler(e.message) }
    finally { setLaedt(false) }
  }

  function pdfHerunterladen() {
    try {
      generiereNkPdf(abrechnung, immobilie).save(`NK-Abrechnung-${abrechnung.mieter_name}-${jahr}.pdf`)
    } catch (e) { setFehler(e.message) }
  }

  const euro = (n) => Number(n).toLocaleString('de-DE', { style: 'currency', currency: 'EUR' })

  return (
    <div className="space-y-5">
      <div>
        <h3 className="font-serif text-lg font-semibold text-navy-700">NK-Abrechnung erstellen</h3>
        <p className="text-xs text-navy-400 mt-0.5">KI liest die WEG-Jahresabrechnung und berechnet den Mieteranteil inkl. Grundsteuer</p>
      </div>

      {/* Einstellungen */}
      <div className="card space-y-4">
        <div>
          <label className="label">Abrechnungsjahr</label>
          <select className="input max-w-xs" value={jahr} onChange={e => { const j = e.target.value; setJahr(j); setAbrechnung(immobilie.nk_abrechnungen?.[j] || null) }}>
            {Array.from({ length: 6 }, (_, i) => aktuellesJahr - 1 - i).map(j => (
              <option key={j} value={j}>{j}</option>
            ))}
          </select>
        </div>

        {mieterListe.length > 0 && (
          <div>
            <label className="label">Mieter</label>
            <select className="input" value={ausgewaehlteMieterId} onChange={e => setAusgewaehlteMieterId(e.target.value)}>
              {mieterListe.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
            </select>
            {mieter && (
              <p className="text-xs text-navy-400 mt-1">
                NK-Vorauszahlung: {euro((Number(mieter.nebenkosten) || 0) * 12)} / Jahr
              </p>
            )}
          </div>
        )}

        <div>
          <label className="label">Grundsteuer {jahr}</label>
          {grundsteuer
            ? <p className="text-sm text-navy-700 font-medium">{euro(grundsteuer.betrag)} — wird automatisch einbezogen ✓</p>
            : <p className="text-xs text-amber-600">Noch nicht eingetragen — bitte unter „Steuern" ergänzen für vollständige Abrechnung</p>
          }
        </div>

        {/* WEG-Jahresabrechnung wählen */}
        <div>
          <label className="label">WEG-Jahresabrechnung (PDF)</label>
          {jahresabrechnungen.length > 0 && (
            <div className="space-y-1.5 mb-3">
              {jahresabrechnungen.map(w => (
                <button
                  key={w.id}
                  onClick={() => { setPfad(w.dokument.pfad); setAbrechnung(null) }}
                  className={`w-full flex items-center gap-2 px-3 py-2 rounded-lg text-xs text-left border transition-all ${aktiverPfad === w.dokument.pfad ? 'border-brand-500 bg-brand-500/5 text-brand-700' : 'border-navy-100 hover:border-navy-200 text-navy-600'}`}
                >
                  <FileText size={13} />
                  <span>{w.dokument._fileName || w.dokument.pfad?.split('/').pop()}</span>
                  <span className="ml-auto text-navy-400">{w.jahr}</span>
                </button>
              ))}
            </div>
          )}
          <button
            onClick={() => fileRef.current?.click()}
            className="flex items-center gap-2 px-3 py-2 rounded-lg text-xs border border-dashed border-navy-200 text-navy-500 hover:border-brand-500 hover:text-brand-600 transition-all"
          >
            <Upload size={13} /> Neue Jahresabrechnung hochladen
          </button>
          <input ref={fileRef} type="file" accept="application/pdf" className="hidden"
            onChange={e => { if (e.target.files?.[0]) uploadUndAnalysieren(e.target.files[0]) }} />
        </div>

        {!laedt && (
          jahresabrechnungen.length > 0 ? (
            <button
              onClick={() => analysieren(aktiverPfad)}
              className="flex items-center gap-2 px-4 py-2.5 rounded-lg text-sm font-medium text-white w-full justify-center"
              style={{ background: '#2e6b52' }}
            >
              <Receipt size={15} /> Abrechnung für {mieter?.name || 'Mieter'} erstellen
            </button>
          ) : (
            <div className="flex items-start gap-2 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2.5 text-xs text-amber-700">
              <AlertTriangle size={13} className="shrink-0 mt-0.5" />
              Keine NK-Abrechnung möglich — bitte zuerst eine WEG-Jahresabrechnung unter „Wirtschaftspläne" hochladen.
            </div>
          )
        )}

        {laedt && (
          <div className="flex items-center gap-2 text-sm text-navy-500 justify-center py-2">
            <Loader2 size={16} className="animate-spin" /> KI analysiert Jahresabrechnung…
          </div>
        )}

        {fehler && (
          <div className="flex items-start gap-2 bg-red-50 border border-red-200 rounded-lg px-3 py-2.5 text-xs text-red-700">
            <AlertTriangle size={13} className="shrink-0 mt-0.5" /> {fehler}
          </div>
        )}
      </div>

      {/* Ergebnis */}
      {abrechnung && (
        <div className="space-y-4">
          {/* Saldo-Banner */}
          <div className={`rounded-xl px-4 py-4 flex items-center justify-between ${abrechnung.ist_nachzahlung ? 'bg-red-50 border border-red-200' : 'bg-green-50 border border-green-200'}`}>
            <div>
              <p className="text-sm font-semibold" style={{ color: abrechnung.ist_nachzahlung ? '#dc2626' : '#16a34a' }}>
                {abrechnung.ist_nachzahlung ? 'Nachzahlung fällig' : 'Guthaben für Mieter'}
              </p>
              <p className="text-xs mt-0.5" style={{ color: abrechnung.ist_nachzahlung ? '#7f1d1d' : '#166534' }}>
                Abrechnung {abrechnung.abrechnungsjahr} · {abrechnung.mieter_name} · {abrechnung.objekt}
              </p>
            </div>
            <p className="text-2xl font-bold font-serif" style={{ color: abrechnung.ist_nachzahlung ? '#dc2626' : '#16a34a' }}>
              {euro(Math.abs(abrechnung.saldo))}
            </p>
          </div>

          {/* KPIs */}
          <div className="flex flex-col gap-3">
            <div className="card text-center py-3">
              <p className="label mb-1">Umlagefähige Kosten gesamt</p>
              <p className="text-lg font-bold text-navy-700 font-serif">{euro(abrechnung.summe_umlagefaehig_gesamt)}</p>
            </div>
            <div className="card text-center py-3">
              <p className="label mb-1">Anteil {abrechnung.mieter_name} ({abrechnung.anteil_prozent}%)</p>
              <p className="text-lg font-bold text-navy-700 font-serif">{euro(abrechnung.anteil_mieter_gesamt)}</p>
            </div>
            <div className="card text-center py-3">
              <p className="label mb-1">Vorauszahlungen geleistet</p>
              <p className="text-lg font-bold text-brand-600 font-serif">{euro(abrechnung.vorauszahlungen)}</p>
            </div>
          </div>

          {/* Kostenpositionen */}
          <div className="card p-0 overflow-hidden">
            <div className="px-4 py-2.5 border-b" style={{ background: 'var(--bg-hover)', borderColor: 'var(--border)' }}>
              <div className="grid grid-cols-[1fr_auto_auto] gap-3 text-[10px] text-navy-400 uppercase tracking-widest font-semibold">
                <span>Position</span><span className="text-right">Gesamt</span><span className="text-right">Ihr Anteil</span>
              </div>
            </div>
            {(abrechnung.positionen || []).filter(p => p.umlagefaehig && Number(p.anteil_mieter) > 0).map((p, i, arr) => (
              <div key={i} className={`px-4 py-3 grid grid-cols-[1fr_auto_auto] gap-3 items-start ${i < arr.length - 1 ? 'border-b' : ''}`} style={{ borderColor: '#f0e8dc' }}>
                <div>
                  <p className="text-xs font-medium text-navy-700">{p.name}</p>
                  {p.hinweis && <p className="text-[10px] text-navy-400 mt-0.5">{p.hinweis}</p>}
                </div>
                <p className="text-xs text-navy-500 text-right shrink-0">{euro(p.gesamtbetrag)}</p>
                <p className="text-xs font-semibold text-navy-700 text-right shrink-0">{euro(p.anteil_mieter)}</p>
              </div>
            ))}
            <div className="px-4 py-3 grid grid-cols-[1fr_auto_auto] gap-3 border-t font-semibold" style={{ background: 'var(--bg-hover)', borderColor: 'var(--border)' }}>
              <span className="text-sm text-navy-600">Summe umlagefähig</span>
              <span className="text-sm text-navy-700 text-right">{euro(abrechnung.summe_umlagefaehig_gesamt)}</span>
              <span className="text-sm text-navy-700 text-right">{euro(abrechnung.anteil_mieter_gesamt)}</span>
            </div>
          </div>

          {/* Nicht umlagefähig */}
          {abrechnung.nicht_umlagefaehige_positionen?.length > 0 && (
            <div className="rounded-xl px-4 py-3" style={{ background: 'var(--bg-hover)', border: '1px solid var(--border)' }}>
              <p className="text-[10px] font-semibold text-navy-500 uppercase tracking-widest mb-2">Nicht umlagefähig (trägt Eigentümer)</p>
              {abrechnung.nicht_umlagefaehige_positionen.map((p, i) => (
                <p key={i} className="text-xs text-navy-500 flex items-start gap-1.5 mb-1">
                  <span className="text-navy-300 shrink-0">—</span>
                  {typeof p === 'string' ? p : `${p.name || ''}${p.betrag_eigentuemer ? ` (${euro(p.betrag_eigentuemer)})` : ''}`}
                </p>
              ))}
            </div>
          )}

          {/* Hinweise */}
          {abrechnung.hinweise?.length > 0 && (
            <div className="rounded-xl px-4 py-3 space-y-1.5" style={{ background: '#fef9ed', border: '1px solid #fde68a' }}>
              <p className="text-[10px] font-semibold text-amber-700 uppercase tracking-widest mb-1">Hinweise</p>
              {abrechnung.hinweise.map((h, i) => (
                <p key={i} className="text-xs text-amber-800 flex items-start gap-1.5">
                  <Info size={11} className="shrink-0 mt-0.5" />{h}
                </p>
              ))}
            </div>
          )}

          <button
            onClick={pdfHerunterladen}
            className="flex items-center gap-2 px-4 py-2.5 rounded-lg text-sm font-medium w-full justify-center border"
            style={{ borderColor: '#2e6b52', color: '#2e6b52' }}
          >
            <Download size={15} /> PDF herunterladen
          </button>

          <p className="text-[10px] text-navy-400 italic text-center">
            Diese Abrechnung wurde KI-gestützt erstellt und dient als Entwurf. Bitte vor dem Versand prüfen.
          </p>
        </div>
      )}
    </div>
  )
}

// ─── KI-Steuercheck Tab ───────────────────────────────────────────────────────
function SteuercheckTab({ immobilie, onSave }) {
  const aktuellesJahr = new Date().getFullYear()
  const [steuerjahr, setSteuerjahr] = useState(String(aktuellesJahr - 1))
  const [laeuft, setLaeuft] = useState(false)
  const [fehler, setFehler] = useState(null)

  const gespeicherteAnalysen = immobilie.steuercheck || {}
  const analyse = gespeicherteAnalysen[steuerjahr] || null

  async function checkStarten() {
    setLaeuft(true); setFehler(null)
    try {
      const { data: { session } } = await supabase.auth.getSession()
      const res = await fetch(
        'https://ygcmfrwgailmjanoyozm.supabase.co/functions/v1/steuercheck-immobilie',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${session?.access_token}`,
          },
          body: JSON.stringify({ immobilie, steuerjahr }),
        }
      )
      const json = await res.json()
      if (!res.ok) throw new Error(json.error || 'Analyse fehlgeschlagen')
      const aktualisiert = { ...gespeicherteAnalysen, [steuerjahr]: json.analyse }
      onSave({ ...immobilie, steuercheck: aktualisiert })
    } catch (err) {
      setFehler(err.message)
    } finally {
      setLaeuft(false)
    }
  }

  const jahre = Array.from({ length: 10 }, (_, i) => String(aktuellesJahr - i))

  return (
    <div className="space-y-5">
      {/* Disclaimer */}
      <div className="flex items-start gap-2 rounded-xl px-4 py-3 text-sm" style={{ background: '#fff8e6', border: '1px solid #f5dfa0' }}>
        <Info size={15} className="shrink-0 mt-0.5" style={{ color: '#b45309' }} />
        <p style={{ color: '#7a5000' }}>Diese KI-Analyse ist eine Orientierungshilfe — kein Steuerberatungsersatz. Bitte mit einem Steuerberater abstimmen.</p>
      </div>

      {/* Jahresauswahl + Button */}
      <div className="card flex items-center gap-4">
        <div>
          <label className="label">Steuerjahr</label>
          <select className="input w-32" value={steuerjahr} onChange={e => setSteuerjahr(e.target.value)}>
            {jahre.map(j => <option key={j} value={j}>{j}</option>)}
          </select>
        </div>
        <div className="flex-1" />
        <button
          onClick={checkStarten}
          disabled={laeuft}
          className="btn-primary flex items-center gap-2 disabled:opacity-60 mt-4"
        >
          {laeuft ? <><Loader2 size={15} className="animate-spin" /> KI analysiert…</> : <><Sparkles size={15} /> Steuercheck {steuerjahr} starten</>}
        </button>
      </div>

      {fehler && (
        <div className="rounded-xl px-4 py-3 text-sm text-red-700 bg-red-50 border border-red-200 flex items-center gap-2">
          <AlertCircle size={14} /> {fehler}
        </div>
      )}

      {analyse && (
        <div className="space-y-4">
          {/* Ergebnis-Banner */}
          <div className={`rounded-xl px-5 py-4 flex items-center justify-between`}
            style={{
              background: analyse.ergebnis?.ueberschuss_verlust >= 0 ? 'var(--hint-rot-bg)' : 'var(--hint-info-bg)',
              border: `1px solid ${analyse.ergebnis?.ueberschuss_verlust >= 0 ? 'var(--hint-rot-border)' : 'var(--hint-info-border)'}`
            }}>
            <div>
              <p className="text-xs uppercase tracking-wide font-semibold mb-0.5"
                style={{ color: analyse.ergebnis?.ueberschuss_verlust >= 0 ? '#7a1e1e' : '#2e6b52' }}>
                Steuerliches Ergebnis {steuerjahr}
              </p>
              <p className="font-serif text-2xl font-bold"
                style={{ color: analyse.ergebnis?.ueberschuss_verlust >= 0 ? '#7a1e1e' : '#2e6b52' }}>
                {euro(Math.abs(analyse.ergebnis?.ueberschuss_verlust || 0))}
                <span className="text-sm font-normal ml-2">
                  {analyse.ergebnis?.ueberschuss_verlust >= 0 ? 'Überschuss (zu versteuern)' : 'Verlust (verrechenbar)'}
                </span>
              </p>
            </div>
            {analyse.ergebnis?.ueberschuss_verlust >= 0
              ? <TrendingUp size={28} style={{ color: '#7a1e1e', opacity: 0.5 }} />
              : <TrendingDown size={28} style={{ color: '#2e6b52', opacity: 0.5 }} />}
          </div>

          {/* Einnahmen vs. Werbungskosten */}
          <div className="grid grid-cols-2 gap-3">
            <div className="card text-center">
              <p className="text-[10px] text-navy-400 uppercase tracking-wide mb-1">Mieteinnahmen</p>
              <p className="text-lg font-bold text-navy-800">{euro(analyse.einnahmen?.gesamt || 0)}</p>
            </div>
            <div className="card text-center">
              <p className="text-[10px] text-navy-400 uppercase tracking-wide mb-1">Werbungskosten</p>
              <p className="text-lg font-bold" style={{ color: '#2e6b52' }}>{euro(analyse.ergebnis?.werbungskosten_gesamt || 0)}</p>
            </div>
          </div>

          {/* Werbungskosten Detail */}
          {analyse.werbungskosten?.length > 0 && (
            <div className="card space-y-3">
              <p className="text-xs font-semibold text-navy-500 uppercase tracking-wide">Werbungskosten im Detail</p>
              {analyse.werbungskosten.map((w, i) => (
                <div key={i} className="flex items-start justify-between gap-3 pb-3 border-b border-navy-50 last:border-0 last:pb-0">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-navy-800">{w.kategorie}</p>
                    <p className="text-xs text-navy-400 mt-0.5">{w.erklaerung}</p>
                  </div>
                  <p className="text-sm font-bold shrink-0" style={{ color: '#2e6b52' }}>{euro(w.betrag)}</p>
                </div>
              ))}
            </div>
          )}

          {/* Instandhaltung sofort absetzbar */}
          {analyse.instandhaltung_sofort?.length > 0 && (
            <div className="card space-y-2">
              <p className="text-xs font-semibold uppercase tracking-wide flex items-center gap-1.5" style={{ color: '#2e6b52' }}>
                <Check size={13} /> Sofort absetzbar (Erhaltungsaufwand)
              </p>
              {analyse.instandhaltung_sofort.map((m, i) => (
                <div key={i} className="flex items-start justify-between gap-3 rounded-lg px-3 py-2" style={{ background: 'var(--hint-info-bg)' }}>
                  <div className="min-w-0">
                    <p className="text-xs font-semibold text-navy-800">{m.beschreibung}</p>
                    <p className="text-xs text-navy-400">{m.begruendung}</p>
                  </div>
                  <p className="text-sm font-bold shrink-0" style={{ color: '#2e6b52' }}>{euro(m.betrag)}</p>
                </div>
              ))}
            </div>
          )}

          {/* Instandhaltung verteilt */}
          {analyse.instandhaltung_verteilt?.length > 0 && (
            <div className="card space-y-2">
              <p className="text-xs font-semibold uppercase tracking-wide flex items-center gap-1.5" style={{ color: '#b45309' }}>
                <Calendar size={13} /> Über mehrere Jahre zu verteilen (Herstellungsaufwand)
              </p>
              {analyse.instandhaltung_verteilt.map((m, i) => (
                <div key={i} className="rounded-lg px-3 py-2.5 space-y-1" style={{ background: '#fff8e6', border: '1px solid #f5dfa0' }}>
                  <div className="flex justify-between">
                    <p className="text-xs font-semibold text-navy-800">{m.beschreibung}</p>
                    <p className="text-sm font-bold" style={{ color: '#b45309' }}>{euro(m.betrag)}</p>
                  </div>
                  <p className="text-xs text-navy-500">{m.begruendung}</p>
                  <p className="text-xs font-medium" style={{ color: '#b45309' }}>
                    {euro(m.absetzbar_pro_jahr)} / Jahr über {m.nutzungsdauer_jahre} Jahre
                  </p>
                </div>
              ))}
            </div>
          )}

          {/* Empfehlungen */}
          {analyse.empfehlungen?.length > 0 && (
            <div className="card space-y-2">
              <p className="text-xs font-semibold text-navy-500 uppercase tracking-wide">Empfehlungen</p>
              {analyse.empfehlungen.map((e, i) => (
                <div key={i} className="flex items-start gap-2 text-xs text-navy-700">
                  <span style={{ color: '#5b4fa8' }}>→</span> {e}
                </div>
              ))}
            </div>
          )}

          <p className="text-xs text-navy-400 text-center italic">{analyse.disclaimer}</p>
        </div>
      )}
    </div>
  )
}

function ImmobilieDetail({ immobilie, onSave, onZurueck, onLoeschen, userEmail }) {
  const [aktiverTab, setAktiverTab] = useState('uebersicht')
  const sichtbareTabs = TABS.filter(t => !t.adminOnly || userEmail === ADMIN_EMAIL)

  const alleKredite = immobilie.kredite?.length > 0
    ? immobilie.kredite
    : (immobilie.finanzierung && (immobilie.finanzierung.zinssatz || immobilie.finanzierung.zinsen) ? [immobilie.finanzierung] : [])
  const monatlicheZinsen = alleKredite.reduce((s, k) => s + kreditZinsen(k), 0)
  const monatlicheTilgung = alleKredite.reduce((s, k) => s + kreditTilgung(k), 0)
  const gesamtHausgeld = alleKredite.reduce((s, k) => s + (+k.hausgeld || 0), 0)
  const aktiveMieterDetail = (immobilie.mieter || []).filter(m => istAktiv(m))
  const gesamtKaltmieteDetail = aktiveMieterDetail.reduce((s, m) => s + (aktuelleMietwerte(m)?.kaltmiete || 0), 0)
  const cashflow = gesamtKaltmieteDetail - monatlicheZinsen - monatlicheTilgung - gesamtHausgeld
  const hatCashflow = gesamtKaltmieteDetail > 0 || monatlicheZinsen > 0

  return (
    <div className="space-y-6">
      <div>
        <button onClick={onZurueck} className="flex items-center gap-1.5 text-sm text-navy-500 hover:text-navy-700 mb-4">
          <ChevronLeft size={16} /> Alle Immobilien
        </button>
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="section-title mb-0">{immobilie.name || 'Immobilie'}</h2>
            {immobilie.adresse && <p className="text-sm text-navy-500 flex items-center gap-1.5 mt-1"><MapPin size={13} /> {immobilie.adresse}</p>}
          </div>
          {hatCashflow && (
            <div className="text-right shrink-0">
              <p className="text-xs text-navy-400">Cashflow/Mo.</p>
              <p className={`text-lg font-bold ${cashflow >= 0 ? 'text-brand-600' : 'text-red-500'}`}>
                {cashflow >= 0 ? '+' : ''}{euro(cashflow)}
              </p>
            </div>
          )}
        </div>
      </div>

      <div className="space-y-2">
        <div className="rounded-xl p-1" style={{ background: 'var(--bg-warm-tint)' }}>
          <div className="flex gap-0.5">
            {sichtbareTabs.map(({ id, label, icon: Icon }) => (
              <button key={id} onClick={() => setAktiverTab(id)}
                title={label}
                className={`flex items-center justify-center rounded-lg transition-all flex-1 py-2.5
                  ${aktiverTab === id ? 'bg-[var(--bg-input)] text-navy-700 shadow-sm' : 'text-navy-400 hover:text-navy-600'}`}>
                <Icon size={16} />
              </button>
            ))}
          </div>
        </div>
        <p className="text-xs font-semibold text-navy-500 uppercase tracking-widest text-center">
          {sichtbareTabs.find(t => t.id === aktiverTab)?.label}
        </p>
      </div>

      {aktiverTab === 'uebersicht'         && <UebersichtTab     immobilie={immobilie} onSave={onSave} />}
      {aktiverTab === 'mieter'             && <MieterTab         immobilie={immobilie} onSave={onSave} />}
      {aktiverTab === 'finanzierung'       && <FinanzierungTab   immobilie={immobilie} onSave={onSave} />}
      {aktiverTab === 'instandhaltung'     && <InstandhaltungTab immobilie={immobilie} onSave={onSave} />}
      {aktiverTab === 'wirtschaftsplaene'  && <WirtschaftsplaeneTab immobilie={immobilie} onSave={onSave} />}
      {aktiverTab === 'steuern'           && <SteuernTab         immobilie={immobilie} onSave={onSave} />}

      {aktiverTab === 'dokumente'         && <DokumenteTab       immobilie={immobilie} onSave={onSave} />}
      {aktiverTab === 'eigentuemerversamm' && <EigentuemerTab    immobilie={immobilie} onSave={onSave} />}

      <div className="border-t border-navy-100 pt-6">
        <button onClick={() => { if (window.confirm('Immobilie wirklich löschen?')) onLoeschen(immobilie.id) }}
          className="flex items-center gap-2 text-sm text-red-400 hover:text-red-600">
          <Trash2 size={14} /> Immobilie löschen
        </button>
      </div>
    </div>
  )
}

// ─── Neu-Formular ─────────────────────────────────────────────────────────────
function NeuFormular({ onSpeichern, onAbbrechen }) {
  const [form, setForm] = useState({ name: '', adresse: '', flaeche: '', zimmer: '', kaufpreis: '', kaufdatum: '' })
  return (
    <div className="space-y-6">
      <div>
        <button onClick={onAbbrechen} className="flex items-center gap-1.5 text-sm text-navy-500 hover:text-navy-700 mb-4"><ChevronLeft size={16} /> Zurück</button>
        <h2 className="section-title mb-0">Neue Immobilie</h2>
      </div>
      <div className="card space-y-4">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div className="sm:col-span-2">
            <label className="label">Bezeichnung *</label>
            <input className="input" value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} placeholder="z.B. Wohnung München Schwabing" />
          </div>
          <div className="sm:col-span-2">
            <label className="label">Adresse</label>
            <input className="input" value={form.adresse} onChange={e => setForm({ ...form, adresse: e.target.value })} placeholder="Musterstraße 12, 80333 München" />
          </div>
          <div>
            <label className="label">Wohnfläche (m²)</label>
            <input className="input" type="number" value={form.flaeche} onChange={e => setForm({ ...form, flaeche: e.target.value })} placeholder="0" />
          </div>
          <div>
            <label className="label">Anzahl Zimmer</label>
            <input className="input" type="number" step="0.5" value={form.zimmer} onChange={e => setForm({ ...form, zimmer: e.target.value })} placeholder="0" />
          </div>
          <div>
            <label className="label">Kaufpreis (€)</label>
            <input className="input" type="number" value={form.kaufpreis} onChange={e => setForm({ ...form, kaufpreis: e.target.value })} placeholder="0" />
          </div>
          <div>
            <label className="label">Kaufdatum</label>
            <KaufdatumInput value={form.kaufdatum} onChange={v => setForm({ ...form, kaufdatum: v })} />
          </div>
        </div>
        <div className="flex gap-2">
          <button className="btn-primary" onClick={() => { if (form.name.trim()) onSpeichern({ name: '', adresse: '', flaeche: '', zimmer: '', kaufpreis: '', kaufdatum: '', mieter: [], finanzierung: {}, instandhaltung: [], wirtschaftsplaene: [], steuern: [], eigentuemerversammlungen: [], ...form, id: Date.now().toString() }) }}>
            <Check size={14} /> Anlegen
          </button>
          <button className="btn-secondary" onClick={onAbbrechen}><X size={14} /> Abbrechen</button>
        </div>
      </div>
    </div>
  )
}

// ─── Dashboard ────────────────────────────────────────────────────────────────
function ImmobilienDashboard({ immobilien, onNeu, onAuswaehlen }) {
  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between">
        <div>
          <h2 className="section-title mb-0">Immobilien</h2>
          <p className="text-sm text-navy-500 mt-1">Deine Objekte auf einen Blick</p>
        </div>
        <button className="btn-primary shrink-0" onClick={onNeu}><Plus size={15} /> Neu</button>
      </div>

      {immobilien.length === 0 ? (
        <div className="card text-center py-16 border-dashed">
          <Building2 size={48} className="mx-auto mb-3 text-navy-200" />
          <p className="font-serif text-xl text-navy-600 mb-2">Noch keine Immobilien</p>
          <p className="text-sm text-navy-400 mb-6">Füge dein erstes Objekt hinzu.</p>
          <button className="btn-primary mx-auto" onClick={onNeu}><Plus size={15} /> Erste Immobilie anlegen</button>
        </div>
      ) : (
        <>
        {immobilien.length > 1 && (() => {
          const alle = immobilien.map(immo => {
            const aktiv = (immo.mieter || []).filter(m => istAktiv(m))
            const kredite = immo.kredite?.length > 0 ? immo.kredite : (immo.finanzierung && (immo.finanzierung.zinssatz || immo.finanzierung.zinsen) ? [immo.finanzierung] : [])
            const kaltmiete = aktiv.reduce((s, m) => s + (aktuelleMietwerte(m)?.kaltmiete || 0), 0)
            const zinsen = kredite.reduce((s, k) => s + kreditZinsen(k), 0)
            const tilgung = kredite.reduce((s, k) => s + kreditTilgung(k), 0)
            const hausgeld = kredite.reduce((s, k) => s + (+k.hausgeld || 0), 0)
            const cashflow = kaltmiete - zinsen - tilgung - hausgeld
            return { kaltmiete, zinsen, tilgung, hausgeld, cashflow }
          })
          const g = alle.reduce((s, k) => ({
            kaltmiete: s.kaltmiete + k.kaltmiete,
            zinsen: s.zinsen + k.zinsen,
            tilgung: s.tilgung + k.tilgung,
            hausgeld: s.hausgeld + k.hausgeld,
            cashflow: s.cashflow + k.cashflow,
          }), { kaltmiete: 0, zinsen: 0, tilgung: 0, hausgeld: 0, cashflow: 0 })
          const belastung = g.zinsen + g.tilgung + g.hausgeld
          const negativ = alle.filter(k => k.cashflow < 0).length
          return (
            <div className="card mb-2">
              <h3 className="font-serif font-semibold text-navy-700 mb-3 text-sm">Gesamtübersicht — {immobilien.length} Objekte</h3>
              <div className="space-y-2 mb-3">
                <div className="flex justify-between items-center py-2 border-b" style={{ borderColor: '#f0e8dc' }}>
                  <span className="text-sm text-navy-500">Mieteinnahmen gesamt</span>
                  <span className="text-sm font-bold text-brand-600">+ {euro(g.kaltmiete)} / Mo.</span>
                </div>
                <div className="flex justify-between items-center py-2 border-b" style={{ borderColor: '#f0e8dc' }}>
                  <span className="text-sm text-navy-500">Zinsen</span>
                  <span className="text-sm font-medium text-red-500">− {euro(g.zinsen)} / Mo.</span>
                </div>
                <div className="flex justify-between items-center py-2 border-b" style={{ borderColor: '#f0e8dc' }}>
                  <span className="text-sm text-navy-500">Tilgung</span>
                  <span className="text-sm font-medium text-red-500">− {euro(g.tilgung)} / Mo.</span>
                </div>
                {g.hausgeld > 0 && (
                  <div className="flex justify-between items-center py-2 border-b" style={{ borderColor: '#f0e8dc' }}>
                    <span className="text-sm text-navy-500">Hausgeld</span>
                    <span className="text-sm font-medium text-red-500">− {euro(g.hausgeld)} / Mo.</span>
                  </div>
                )}
                <div className="flex justify-between items-center pt-2">
                  <span className="text-sm font-semibold text-navy-700">Gesamt-Cashflow</span>
                  <span className={`text-base font-bold ${g.cashflow >= 0 ? 'text-brand-600' : 'text-red-500'}`}>
                    {g.cashflow >= 0 ? '+' : ''}{euro(g.cashflow)} / Mo.
                  </span>
                </div>
              </div>
              {negativ > 0 && <p className="text-xs text-amber-600">⚠ {negativ} Objekt{negativ > 1 ? 'e' : ''} mit negativem Cashflow</p>}
            </div>
          )
        })()}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          {immobilien.map(immo => {
            const aktiveMieterListe = (immo.mieter || []).filter(m => istAktiv(m))
            const immoKredite = immo.kredite?.length > 0
              ? immo.kredite
              : (immo.finanzierung && (immo.finanzierung.zinssatz || immo.finanzierung.zinsen) ? [immo.finanzierung] : [])
            const monatlicheZinsen = immoKredite.reduce((s, k) => s + kreditZinsen(k), 0)
            const monatlicheTilgung = immoKredite.reduce((s, k) => s + kreditTilgung(k), 0)
            const gesamtKaltmiete = aktiveMieterListe.reduce((s, m) => s + (aktuelleMietwerte(m)?.kaltmiete || 0), 0)
            const gesamtNebenkostenListe = aktiveMieterListe.reduce((s, m) => s + (aktuelleMietwerte(m)?.nebenkosten || 0), 0)
            const cashflow = gesamtKaltmiete - monatlicheZinsen - monatlicheTilgung - immoKredite.reduce((s, k) => s + (+k.hausgeld || 0), 0)
            const immoMwstAktiv = aktiveMieterListe.some(m => m.mwst_aktiv)
            const hatCashflow = gesamtKaltmiete > 0 || monatlicheZinsen > 0
            const hatAktiv = aktiveMieterListe.length > 0

            return (
              <button key={immo.id} onClick={() => onAuswaehlen(immo.id)}
                className="card text-left hover:border-brand-500 hover:shadow-md transition-all duration-200 group">
                <div className="flex items-start justify-between gap-3 mb-4">
                  <div className="w-10 h-10 rounded-xl bg-brand-500 flex items-center justify-center shrink-0">
                    <Building2 size={18} className="text-white" />
                  </div>
                  <span className={`text-xs px-2 py-0.5 rounded-full font-medium shrink-0 ${hatAktiv ? 'bg-brand-500/10 text-brand-600' : 'bg-navy-100 text-navy-500'}`}>
                    {hatAktiv ? 'Vermietet' : 'Leerstand'}
                  </span>
                </div>
                <h3 className="font-serif text-lg font-semibold text-navy-700 mb-1 group-hover:text-brand-600 transition-colors">
                  {immo.name || 'Unbenannte Immobilie'}
                </h3>
                {immo.adresse && <p className="text-xs text-navy-400 flex items-center gap-1 mb-3"><MapPin size={11} /> {immo.adresse}</p>}
                <div className="flex gap-4 text-sm border-t border-navy-50 pt-3 mt-3">
                  {immo.flaeche && <div className="flex items-center gap-1 text-navy-600"><Maximize2 size={12} className="text-navy-400" /><span className="font-medium">{immo.flaeche} m²</span></div>}
                  {immo.zimmer && <div className="flex items-center gap-1 text-navy-600"><DoorOpen size={12} className="text-navy-400" /><span className="font-medium">{immo.zimmer} Zi.</span></div>}
                  {immo.kaufpreis && <div className="flex items-center gap-1 text-navy-600 ml-auto"><Euro size={12} className="text-navy-400" /><span className="font-medium text-xs">{Number(immo.kaufpreis).toLocaleString('de-DE')}</span></div>}
                </div>
                {hatCashflow && (
                  <div className="border-t border-navy-50 pt-3 mt-3 space-y-1">
                    {gesamtKaltmiete > 0 && (
                      <div className="flex justify-between text-xs">
                        <span className="text-navy-400">Kaltmiete{immoMwstAktiv ? ' (Netto)' : ''}</span>
                        <span className="text-brand-600 font-medium">+ {euro(gesamtKaltmiete)}</span>
                      </div>
                    )}
                    {gesamtNebenkostenListe > 0 && (
                      <div className="flex justify-between text-xs text-navy-400 italic">
                        <span>Nebenkosten (durchlaufend)</span>
                        <span>{euro(gesamtNebenkostenListe)}</span>
                      </div>
                    )}
                    {monatlicheZinsen > 0 && (
                      <div className="flex justify-between text-xs">
                        <span className="text-navy-400">Zinsen</span>
                        <span className="text-red-500">− {euro(monatlicheZinsen)}</span>
                      </div>
                    )}
                    {monatlicheTilgung > 0 && (
                      <div className="flex justify-between text-xs">
                        <span className="text-navy-400">Tilgung</span>
                        <span className="text-red-500">− {euro(monatlicheTilgung)}</span>
                      </div>
                    )}
                    {immoKredite.reduce((s, k) => s + (+k.hausgeld || 0), 0) > 0 && (
                      <div className="flex justify-between text-xs">
                        <span className="text-navy-400">Hausgeld</span>
                        <span className="text-red-500">− {euro(immoKredite.reduce((s, k) => s + (+k.hausgeld || 0), 0))}</span>
                      </div>
                    )}
                    <div className="flex justify-between text-xs pt-1 border-t border-navy-50 font-semibold">
                      <span className="text-navy-600">Cashflow / Mo.</span>
                      <span className={cashflow >= 0 ? 'text-brand-600' : 'text-red-500'}>
                        {cashflow >= 0 ? '+' : ''}{euro(cashflow)}
                      </span>
                    </div>
                  </div>
                )}
              </button>
            )
          })}
        </div>
        </>
      )}
    </div>
  )
}

// ─── Hauptkomponente ──────────────────────────────────────────────────────────
export default function ImmobilienSeite({ immobilien = [], setImmobilien, aktiveImmoId, setAktiveImmoId }) {
  const [neuModus, setNeuModus] = useState(false)
  const { user } = useAuth()

  const setze = setAktiveImmoId ?? (() => {})

  function speichern(immo) { setImmobilien(immobilien.map(i => i.id === immo.id ? immo : i)) }
  function neuAnlegen(immo) { setImmobilien([...immobilien, immo]); setze(immo.id) }
  function loeschen(id) { setImmobilien(immobilien.filter(i => i.id !== id)); setze(null) }

  const aktiveImmo = aktiveImmoId ? immobilien.find(i => i.id === aktiveImmoId) : null

  if (neuModus) return <NeuFormular onSpeichern={neuAnlegen} onAbbrechen={() => setNeuModus(false)} />
  if (aktiveImmo) return <ImmobilieDetail immobilie={aktiveImmo} onSave={speichern} onZurueck={() => setze(null)} onLoeschen={loeschen} userEmail={user?.email} />
  return <ImmobilienDashboard immobilien={immobilien} onNeu={() => setNeuModus(true)} onAuswaehlen={id => setze(id)} />
}
