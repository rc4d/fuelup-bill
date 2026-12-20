import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import jsPDF from "jspdf";
import { toJpeg } from "html-to-image";
import { getPetrolPrice } from "@/lib/api/petrol-price.functions";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "IndianOil Bill Generator | Mumbai Petrol Receipt PDF" },
      { name: "description", content: "Generate print-ready IndianOil (IOCL) petrol pump bills for Mumbai & Navi Mumbai. Download as PDF." },
    ],
  }),
  component: Index,
});

const DEFAULT_RATES: Record<string, number> = {
  Petrol: 103.44,
  Diesel: 89.97,
  "XP95 Premium Petrol": 109.12,
};

const PRICE_STORAGE_KEY = "fuelup_live_rates_v2";
const DEFAULT_CITY = "navi-mumbai";

type HistoryRate = {
  date: string;
  petrol_price: number;
};

type StoredRates = {
  city: string;
  citySlug: string;
  petrol: number;
  yesterday: number | null;
  diesel: number | null;
  updatedOn: string | null;
  last10Days: HistoryRate[];
  fetchedAt: string;
};

function loadStoredRates(): StoredRates | null {
  try {
    const raw = window.localStorage.getItem(PRICE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredRates>;
    if (
      typeof parsed.petrol !== "number" ||
      !Number.isFinite(parsed.petrol) ||
      parsed.citySlug !== DEFAULT_CITY
    ) {
      return null;
    }
    return {
      city: typeof parsed.city === "string" ? parsed.city : "Navi Mumbai",
      citySlug: parsed.citySlug,
      petrol: parsed.petrol,
      yesterday: typeof parsed.yesterday === "number" ? parsed.yesterday : null,
      diesel: typeof parsed.diesel === "number" ? parsed.diesel : null,
      updatedOn: typeof parsed.updatedOn === "string" ? parsed.updatedOn : null,
      last10Days: Array.isArray(parsed.last10Days) ? parsed.last10Days : [],
      fetchedAt: typeof parsed.fetchedAt === "string" ? parsed.fetchedAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

function shiftIsoDate(iso: string, deltaDays: number): string | null {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays));
  return d.toISOString().slice(0, 10);
}

function resolvePetrolPriceForDate(
  targetDate: string,
  stored: StoredRates,
): { price: number; matchedDate: boolean } {
  if (stored.updatedOn && targetDate === stored.updatedOn) {
    return { price: stored.petrol, matchedDate: true };
  }
  const historyMatch = stored.last10Days.find((entry) => entry.date === targetDate);
  if (historyMatch) {
    return { price: historyMatch.petrol_price, matchedDate: true };
  }
  if (
    stored.updatedOn &&
    stored.yesterday !== null &&
    targetDate === shiftIsoDate(stored.updatedOn, -1)
  ) {
    return { price: stored.yesterday, matchedDate: true };
  }
  return { price: stored.petrol, matchedDate: false };
}

function saveStoredRates(data: StoredRates) {
  try {
    window.localStorage.setItem(PRICE_STORAGE_KEY, JSON.stringify(data));
  } catch {
    // Ignore storage quota / private-mode errors
  }
}

function rand(n: number) { return Math.floor(Math.random() * n); }
function pad(n: number, w: number) { return String(n).padStart(w, "0"); }
function randomVolume() { return (4 + Math.random()).toFixed(2); }
function randomTime() {
  const minMinutes = 5 * 60; // 05:00
  const maxMinutes = 23 * 60 + 30; // 23:30
  const totalMinutes = minMinutes + rand(maxMinutes - minMinutes + 1);
  return `${pad(Math.floor(totalMinutes / 60), 2)}:${pad(totalMinutes % 60, 2)}`;
}

function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1, 2)}-${pad(d.getDate(), 2)}`;
}
function nowTime() {
  const d = new Date();
  return `${pad(d.getHours(), 2)}:${pad(d.getMinutes(), 2)}`;
}

function formatDateShort(iso: string) {
  if (!iso) return "";
  const [y, m, d] = iso.split("-");
  return `${d}/${m}/${y.slice(2)}`;
}

type Meta = {
  invNo: string;
  fccId: string;
  fipNo: string;
  nozzleNo: string;
  atot: string;
  vtot: string;
  printedDate: string;
  printedTime: string;
};

function genMeta(date: string, time: string): Meta {
  return {
    invNo: `${pad(rand(1000000000000), 12)}E${pad(rand(1000000), 6)}`.slice(0, 21),
    fccId: pad(rand(1000000000), 16),
    fipNo: pad(1 + rand(6), 2),
    nozzleNo: pad(1 + rand(4), 2),
    atot: (100000000 + Math.random() * 50000000).toFixed(2).padStart(11, "0"),
    vtot: (1000000 + Math.random() * 500000).toFixed(3).padStart(11, "0"),
    printedDate: formatDateShort(date),
    printedTime: time,
  };
}

function Index() {
  const [qty, setQty] = useState("4.22");
  const [date, setDate] = useState(todayStr());
  const [time, setTime] = useState(nowTime());
  const [rates, setRates] = useState<Record<string, number>>(DEFAULT_RATES);
  const [storedRates, setStoredRates] = useState<StoredRates | null>(null);
  const [fuel, setFuel] = useState<string>("Petrol");
  const [rate, setRate] = useState<string>(DEFAULT_RATES["Petrol"].toFixed(2));
  const [priceStatus, setPriceStatus] = useState<"idle" | "loading" | "live" | "edited" | "error">("idle");
  const [liveCity, setLiveCity] = useState<string>("Navi Mumbai");
  const [dateMatched, setDateMatched] = useState<boolean>(true);
  const [meta, setMeta] = useState<Meta | null>(null);

  function applyStoredRates(stored: StoredRates, targetFuel: string, targetDate: string) {
    const petrolResult = resolvePetrolPriceForDate(targetDate, stored);
    const nextRates: Record<string, number> = {
      ...DEFAULT_RATES,
      Petrol: petrolResult.price,
      ...(stored.diesel !== null ? { Diesel: stored.diesel } : {}),
    };
    setStoredRates(stored);
    setRates(nextRates);
    setLiveCity(stored.city);
    setDateMatched(targetFuel === "Petrol" ? petrolResult.matchedDate : true);
    setRate(nextRates[targetFuel].toFixed(2));
    setPriceStatus("live");
  }

  async function fetchAndStoreLivePrice() {
    setPriceStatus("loading");
    try {
      const data = await getPetrolPrice({ data: { city: DEFAULT_CITY } });
      const stored: StoredRates = {
        city: data.city,
        citySlug: data.city_slug,
        petrol: data.petrol.today,
        yesterday: data.petrol.yesterday,
        diesel: data.diesel.today,
        updatedOn: data.updated_on,
        last10Days: data.last_10_days.map((d) => ({
          date: d.date,
          petrol_price: d.petrol_price,
        })),
        fetchedAt: data.fetched_at,
      };
      saveStoredRates(stored);
      applyStoredRates(stored, fuel, date);
    } catch (err) {
      console.error("Failed to fetch live petrol price:", err);
      setPriceStatus("error");
    }
  }

  // First-time live price fetch / localStorage hydrate
  useEffect(() => {
    const stored = loadStoredRates();
    if (stored) {
      applyStoredRates(stored, fuel, date);
    } else {
      void fetchAndStoreLivePrice();
    }
  }, []);

  // Client-only random meta on mount and whenever date changes
  useEffect(() => {
    setMeta(genMeta(date, time));
  }, [date]);

  const handleDateChange = (nextDate: string) => {
    setDate(nextDate);
    setTime(randomTime());
    setQty(randomVolume());
    if (storedRates && fuel === "Petrol" && priceStatus !== "edited") {
      const petrolResult = resolvePetrolPriceForDate(nextDate, storedRates);
      setRates((prev) => ({ ...prev, Petrol: petrolResult.price }));
      setRate(petrolResult.price.toFixed(2));
      setDateMatched(petrolResult.matchedDate);
    }
  };

  const handleFuelChange = (nextFuel: string) => {
    setFuel(nextFuel);
    if (storedRates && nextFuel === "Petrol") {
      const petrolResult = resolvePetrolPriceForDate(date, storedRates);
      setRates((prev) => ({ ...prev, Petrol: petrolResult.price }));
      setRate(petrolResult.price.toFixed(2));
      setDateMatched(petrolResult.matchedDate);
    } else {
      setRate(rates[nextFuel].toFixed(2));
      setDateMatched(true);
    }
    if (priceStatus === "edited") {
      setPriceStatus("live");
    }
  };

  const handleRateChange = (val: string) => {
    setRate(val);
    setPriceStatus("edited");
  };

  const q = Math.max(0, parseFloat(qty) || 0);
  const r = Math.max(0, parseFloat(rate) || 0);
  const total = Math.round(q * r * 100) / 100;

  const billRef = useRef<HTMLDivElement>(null);

  async function downloadPDF() {
    if (!billRef.current) return;
    const el = billRef.current;
    try {
      const dataUrl = await toJpeg(el, {
        pixelRatio: 2,
        quality: 0.88,
        backgroundColor: "#ffffff",
        cacheBust: true,
      });
      const imgEl = new Image();
      imgEl.src = dataUrl;
      await new Promise((res) => { imgEl.onload = res; });
      const widthMM = 80;
      const heightMM = (imgEl.height / imgEl.width) * widthMM;
      const pdf = new jsPDF({ unit: "mm", format: [widthMM, heightMM], orientation: "portrait", compress: true });
      pdf.addImage(dataUrl, "JPEG", 0, 0, widthMM, heightMM);
      const [, m, day] = date.split("-").map(Number);
      const _months = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
      const _fname = `${pad(day, 2)}${_months[m - 1]}_${Math.floor(total)}_${meta?.invNo ?? "receipt"}_FuelBill.pdf`;
      pdf.save(_fname);
    } catch (err) {
      console.error("PDF generation failed:", err);
      alert("Failed to generate PDF. Please try again.");
    }
  }

  const regenerate = () => setMeta(genMeta(date, time));

  return (
    <div className="min-h-screen bg-slate-50">
      <header className="bg-white border-b border-slate-200">
        <div className="max-w-6xl mx-auto px-4 py-3 flex items-center gap-3">
          <IOCLLogo className="h-9" />
          <div>
            <h1 className="text-base font-semibold text-slate-900 leading-tight">IndianOil Bill Generator</h1>
            <p className="text-xs text-slate-500">Thermal receipt · Mumbai & Navi Mumbai</p>
          </div>
        </div>
      </header>

      <main className="max-w-6xl mx-auto px-4 py-6 grid gap-6 lg:grid-cols-[380px_1fr]">
        {/* FORM */}
        <section className="bg-white rounded-xl border border-slate-200 p-5 h-fit">
          <h2 className="text-sm font-semibold text-slate-900 mb-4">Bill Details</h2>
          <div className="space-y-4">
            <Field label="Fuel Type">
              <select
                value={fuel}
                onChange={(e) => handleFuelChange(e.target.value)}
                className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm bg-white"
              >
                {Object.keys(rates).map((k) => <option key={k}>{k}</option>)}
              </select>
            </Field>

            <div className="grid grid-cols-2 gap-3">
              <Field label="Volume (Litres)">
                <input type="number" step="0.01" min="0" value={qty}
                  onChange={(e) => setQty(e.target.value)}
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm" />
              </Field>
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block text-xs font-medium text-slate-700">Rate (₹/L)</label>
                  <button
                    type="button"
                    onClick={() => void fetchAndStoreLivePrice()}
                    disabled={priceStatus === "loading"}
                    className="text-[11px] font-medium text-[#E8411A] hover:underline disabled:opacity-50"
                  >
                    {priceStatus === "loading" ? "Fetching..." : "Refresh live"}
                  </button>
                </div>
                <input type="number" step="0.01" min="0" value={rate}
                  onChange={(e) => handleRateChange(e.target.value)}
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm" />
                {priceStatus === "live" && (
                  <p className="text-[11px] text-emerald-600 mt-1">
                    {dateMatched
                      ? `Live ${liveCity} rate`
                      : `Latest ${liveCity} rate (no history for ${date})`}
                  </p>
                )}
                {priceStatus === "edited" && (
                  <p className="text-[11px] text-slate-500 mt-1">Custom rate (edited)</p>
                )}
                {priceStatus === "error" && (
                  <p className="text-[11px] text-amber-600 mt-1">Using default rate</p>
                )}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <Field label="Date">
                <input type="date" value={date} onChange={(e) => handleDateChange(e.target.value)}
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm" />
              </Field>
              <Field label="Time">
                <input type="time" value={time} onChange={(e) => setTime(e.target.value)}
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm" />
              </Field>
            </div>

            <div className="pt-2 flex gap-2">
              <button onClick={regenerate}
                className="flex-1 border border-slate-300 text-slate-700 text-sm font-medium rounded-md py-2.5 hover:bg-slate-50 transition">
                Regenerate IDs
              </button>
              <button onClick={downloadPDF}
                className="flex-1 bg-[#E8411A] hover:bg-[#cc3814] text-white text-sm font-medium rounded-md py-2.5 transition">
                Download PDF
              </button>
            </div>

            <div className="text-xs text-slate-500 pt-2 border-t border-slate-100">
              Total: <span className="font-semibold text-slate-900">₹{total.toFixed(2)}</span>
            </div>
          </div>
        </section>

        {/* PREVIEW — thermal receipt */}
        <section>
          <div className="text-xs text-slate-500 mb-2">Live Preview (80mm thermal)</div>
          <div className="overflow-auto flex justify-center">
            {meta && (
              <div
                ref={billRef}
                className="bg-white text-black"
                style={{
                  width: "302px", // ~80mm @ ~96dpi
                  padding: "18px 16px",
                  fontFamily: "'Courier New', ui-monospace, monospace",
                  fontSize: "13px",
                  lineHeight: 1.35,
                  color: "#111",
                  boxShadow: "0 1px 3px rgba(0,0,0,0.08)",
                }}
              >
                {/* Logo */}
                <div style={{ textAlign: "center", marginBottom: 10 }}>
                  <div style={{
                    position: "relative",
                    width: 90, height: 90,
                    border: "2.5px solid #111", borderRadius: "50%",
                    margin: "0 auto",
                  }}>
                    <div style={{
                      position: "absolute",
                      width: 80, height: 80,
                      border: "1px solid #111", borderRadius: "50%",
                      top: "50%", left: "50%",
                      transform: "translate(-50%, -50%)",
                    }} />
                    <span style={{
                      position: "absolute",
                      top: "50%", left: "50%",
                      transform: "translate(-50%, -50%)",
                      background: "#111", color: "#fff",
                      width: 78, height: 18,
                      display: "flex", alignItems: "center", justifyContent: "center",
                      fontSize: 12, fontWeight: 700,
                      fontFamily: "system-ui, sans-serif",
                      whiteSpace: "nowrap",
                      borderRadius: "5%",
                    }}>इंडियनऑयल</span>
                  </div>
                  <div style={{ fontWeight: 650, fontSize: 20, marginTop: 8, fontFamily: "system-ui, sans-serif", color: "#111" }}>
                    IndianOil
                  </div>
                  <div style={{ fontWeight: 400, fontSize: 20, marginTop: 6 }}>Welcomes You</div>
                </div>


                <Line label="Tel. No." value="" />
                <div style={{ height: 14 }} />
                <Line label="Inv.No" value={meta.invNo} />
                <Line label="FCC ID" value={meta.fccId} />
                <Line label="FIP No" value={meta.fipNo} />
                <Line label="Nozzle No" value={meta.nozzleNo} />
                <Line label="Product" value={fuel} />

                <div style={{ height: 10 }} />
                <Line label="Preset Type" value="Volume" />
                <Line label="Rate(Rs/L)" value={r.toFixed(2)} alignRight />
                <Line label="Volume(L)" value={q.toFixed(2).padStart(8, "0")} alignRight />
                <Line label="Amount(Rs)" value={total.toFixed(2).padStart(8, "0")} alignRight />
                <Line label="Atot" value={meta.atot} />
                <Line label="Vtot" value={meta.vtot} />

                <div style={{ height: 10 }} />
                <Line label="Vehicle No" value="Not Entered" />
                <Line label="Mobile No" value="Not Entered" />

                <div style={{ height: 10 }} />
                <Line label="Date" value={formatDateShort(date)} />
                <Line label="Time" value={time} />

                <div style={{ height: 18 }} />
                <div>Thank You! Please Visit</div>
                <div>Again..</div>

              <div style={{ height: 14 }} />
                <div>Printed on:</div>
                <div>{formatDateShort(date)} {time}</div>
              </div>
            )}
          </div>
        </section>
      </main>
    </div>
  );
}

function Line({ label, value, alignRight }: { label: string; value: string; alignRight?: boolean }) {
  // Format: "Label : value" with colon aligned
  const labelWidth = 11;
  const paddedLabel = label.padEnd(labelWidth, " ");
  return (
    <div style={{ whiteSpace: "pre", display: "flex" }}>
      <span>{paddedLabel}: </span>
      <span style={{ marginLeft: alignRight ? "auto" : 0 }}>{value}</span>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <label className="block text-xs font-medium text-slate-700 mb-1">{label}</label>
      {children}
    </div>
  );
}

function IOCLLogo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 180 60" className={className} xmlns="http://www.w3.org/2000/svg">
      <path d="M28 6 C 18 18, 14 28, 20 40 C 12 36, 10 28, 14 22 C 14 32, 22 36, 22 44 C 22 52, 30 56, 36 52 C 44 48, 46 38, 40 30 C 38 38, 34 40, 32 36 C 36 28, 36 18, 28 6 Z"
        fill="#E8411A" />
      <circle cx="30" cy="40" r="4" fill="#FFC400" />
      <text x="56" y="32" fontFamily="Arial, sans-serif" fontSize="22" fontWeight="700" fill="#1A1A1A">Indian</text>
      <text x="56" y="50" fontFamily="Arial, sans-serif" fontSize="22" fontWeight="700" fill="#E8411A">Oil</text>
    </svg>
  );
}
