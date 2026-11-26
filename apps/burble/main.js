'use strict';
/**
 * Burble - when the tune's overrun burble is on, how often it fires, and what it does to the catalyst.
 *
 * The burble lives in the engine unit's tune; nothing here changes it (every request is a read,
 * kit/readonly-diag.js refuses anything else). It is worked out from what the car sends:
 *   burble on = driving mode in the burble modes (Settings) and rpm in rpmMin..rpmMax and the accelerator
 *   released (pedal <= Settings %, or, without a pedal signal, negative engine torque) and moving (> 5 km/h).
 * Defaults are RSA's for the B48 300 hp tune: Sport only, 1000 - 6000 rpm.
 *
 * Temperatures are the engine unit's own models (DME 0x12, ReadDataByIdentifier), as Live Data reads them:
 *   5896 / 582F  exhaust after the catalyst (model), s16 x 0.1 - 273.14 °C;  OBD PID 3C as a fallback
 *   579B         particulate filter, same scaling
 *   5433         catalyst oxygen storage (mg): its health, falls as the catalyst ages / is damaged
 *   554A         knock control adaptation (°)
 *
 *   Canli      : burble on / ready / off, the three conditions, catalyst and filter temperature
 *   Katalizor  : temperatures now / peak / time over the warning, oxygen storage, knock, coolant and oil
 *   Istatistik : this drive and all drives: burbles, seconds, longest, hottest catalyst
 */
const fs = require('fs');
const path = require('path');
const mgu = require('./kit/mgu');
const { withAlpha } = require('./kit/canvas');
const G = require('./kit/gauges');
const Car = require('./kit/car');
const { ReadOnlyDiag } = require('./kit/readonly-diag');
const { DidReader } = require('./kit/dids');

const W = 1600, H = 520;
const FES = 'de.bmw.infotainment.drivingexcitement.FES', PEDAL = 'de.bmw.powertrain.AcceleratorPedal';
const GO = '#2fd27a', FIRE = '#ff7a1a';
const TEMP = { bytes: 2, signed: true, factor: 0.1, offset: -273.14, min: -40, max: 1200 };
const CAT = [Object.assign({ did: '5896' }, TEMP), Object.assign({ did: '582F' }, TEMP), { obd: '3C', bytes: 2, factor: 0.1, offset: -40, min: -40, max: 1200 }];
const GPF = [Object.assign({ did: '579B' }, TEMP)];
const O2 = [{ did: '5433', bytes: 2, factor: 0.1, min: 0.1, max: 6000 }];
const KNOCK = [{ did: '554A', bytes: 2, signed: true, factor: 0.1, min: -30, max: 30 }];

/** driving mode: enum name or wire number -> 'sport' | 'sportplus' | 'comfort' | 'eco' | null */
function modeOf(x) {
    if (x === undefined || x === null) return null;
    const s = String(x).toUpperCase();
    if (s === '1' || s === 'SPORT_DYNAMIC' || s === '3' || (/SPORT/.test(s) && /INDIV/.test(s))) return 'sport';
    if (s === '2' || s === 'SPORT_EXPERT' || /SPORT_PLUS/.test(s)) return 'sportplus';
    if (/^[456]$/.test(s) || /COMFORT|KOMFORT/.test(s)) return 'comfort';
    if (/^[789]$/.test(s) || /ECO/.test(s)) return 'eco';
    if (s === '10' || /ADAPT/.test(s)) return 'adaptive';
    return null;
}
const MODE_TEXT = { sport: 'SPORT', sportplus: 'SPORT PLUS', comfort: 'COMFORT', eco: 'ECO PRO', adaptive: 'ADAPTIF' };

mgu.run({
    async start(ctx) {
        const { ui, settings, log } = ctx;

        /* ---------- signals ---------- */
        const extra = { live: { mode: null, pedal: null, pedalAt: 0 } };
        const car = new Car(ctx, ['rpm', 'speed', 'temps', 'torque'], {
            [FES]: { statusFESVehicleDynamicSwitchHMI: (v) => { const m = modeOf(v && v.actualValueModeDrivingExperience); if (m) extra.live.mode = m; } },
            [PEDAL]: { AngleAcceleratorPedal: (v) => {
                const p = v && v.actualValueAngleAcceleratorPedal;
                if (G.isNum(p)) { const pct = p * 0.025; if (pct >= -2 && pct <= 102) { extra.live.pedal = G.clamp(pct, 0, 100); extra.live.pedalAt = Date.now(); } }
            } },
        });
        const link = new ReadOnlyDiag(ctx.signals, log);
        link.init().catch((e) => log.warn('diagnostic link: ' + e));
        const rd = new DidReader(link, { ecu: 0x12 });
        const temps = { cat: null, gpf: null, o2: null, knock: null, catFrom: '' };

        /* one value at a time: the catalyst every round (1.5 s), the filter every 3rd, the rest every 10th */
        let round = 0, polling = false;
        async function poll() {
            if (!link.available) return;
            const c = await rd.value('cat', CAT);
            temps.cat = c; temps.catFrom = c === null ? '' : CAT[rd.pick.cat || 0].obd ? 'OBD 3C' : 'DME ' + CAT[rd.pick.cat || 0].did;
            if (round % 3 === 0) temps.gpf = await rd.value('gpf', GPF);
            if (round % 10 === 0) { temps.o2 = await rd.value('o2', O2); temps.knock = await rd.value('knock', KNOCK); }
            round++;
        }
        const pt = setInterval(() => {
            if (polling) return;
            polling = true;
            poll().catch((e) => log.warn('poll: ' + e)).then(() => { polling = false; });
        }, 1500);
        if (pt.unref) pt.unref();

        /* demo temperatures: heat with throttle and burble, cool otherwise */
        const demoT = { cat: 420, gpf: 380 };
        const demo = () => car.data().demo;

        /* ---------- the burble state, 10 times a second ---------- */
        const FILE = path.join(ctx.dataDir, 'burble.json');
        let total = { count: 0, secs: 0, drives: 0, longest: 0, catPeak: null };
        try { total = Object.assign(total, JSON.parse(fs.readFileSync(FILE, 'utf8'))); } catch (e) { /* first start */ }
        const save = () => { try { fs.writeFileSync(FILE, JSON.stringify(total)); } catch (e) { log.warn('save: ' + e); } };
        let saveTimer = null;
        const saveSoon = () => { if (!saveTimer) saveTimer = setTimeout(() => { saveTimer = null; save(); }, 10000); };
        process.on('exit', () => { if (saveTimer) save(); });

        let drive;
        const newDrive = () => { drive = { start: Date.now(), count: 0, secs: 0, longest: 0, catPeak: null, gpfPeak: null, catOver: 0, gpfOver: 0, lastBurble: 0 }; };
        newDrive();
        let on = false, onSince = 0, offSince = 0, counted = false, stoppedSince = 0;
        const now = { state: 'off', cond: { mode: null, rpm: null, pedal: null }, mode: null, pedal: null };

        let lastTick = Date.now();
        function tick() {
            const d = car.data(), t = Date.now(), dm = d.demo, dt = Math.min(1, (t - lastTick) / 1000);
            lastTick = t;
            const mode = dm ? 'sport' : extra.live.mode;
            const pedalKnown = dm || t - extra.live.pedalAt < 5000;
            const pedal = dm ? (d.throttle != null ? d.throttle * 100 : (G.isNum(d.torque) && d.torque > 60 ? 50 : 0)) : pedalKnown ? extra.live.pedal : null;
            const ms = settings.get('modes');
            const modeOk = ms === 'all' ? true : ms === 'sportOnly' ? mode === 'sport' : mode === 'sport' || mode === 'sportplus';
            const rpmOk = G.isNum(d.rpm) && d.rpm >= settings.get('rpmMin') && d.rpm <= settings.get('rpmMax');
            const lift = G.isNum(pedal) ? pedal <= settings.get('pedal') : G.isNum(d.torque) ? d.torque < 0 : false;
            const moving = G.isNum(d.speed) && d.speed > 5;
            const active = modeOk && rpmOk && lift && moving;
            now.cond = { mode: modeOk, rpm: rpmOk, pedal: lift };
            now.mode = mode; now.pedal = pedal;
            now.state = active ? 'on' : modeOk ? 'ready' : 'off';

            // a burble: on for 0.5 s or more; over when off for 0.3 s
            if (active) {
                if (!on) { on = true; onSince = t; counted = false; }
                offSince = 0;
                if (!counted && t - onSince >= 500) {
                    counted = true; drive.count++; total.count++; saveSoon();
                    const pre = (t - onSince) / 1000; drive.secs += pre; total.secs += pre;
                }
                if (counted) { drive.secs += dt; total.secs += dt; drive.lastBurble = t; }
            } else if (on) {
                if (!offSince) offSince = t;
                if (t - offSince >= 300) {
                    on = false;
                    const len = (offSince - onSince) / 1000;
                    if (counted) { drive.longest = Math.max(drive.longest, len); if (len > total.longest) { total.longest = len; saveSoon(); } }
                }
            }

            // demo temperatures follow the demo drive
            if (dm) {
                const heat = 380 + (pedal || 0) * 4.2 + (active ? 260 : 0);
                demoT.cat += (heat - demoT.cat) * 0.02; demoT.gpf += (heat * 0.95 - demoT.gpf) * 0.012;
            }
            const cat = dm ? demoT.cat : temps.cat, gpf = dm ? demoT.gpf : temps.gpf;
            if (G.isNum(cat)) {
                drive.catPeak = Math.max(drive.catPeak || -99, cat);
                if (cat >= settings.get('catWarn')) drive.catOver += dt;
                if (!dm && (total.catPeak === null || cat > total.catPeak)) { total.catPeak = cat; saveSoon(); }
            }
            if (G.isNum(gpf)) { drive.gpfPeak = Math.max(drive.gpfPeak || -99, gpf); if (gpf >= settings.get('gpfWarn')) drive.gpfOver += dt; }

            // engine off for 20 s: the next start is a new drive
            if (!dm && (!G.isNum(d.rpm) || d.rpm < 400)) {
                if (!stoppedSince) stoppedSince = t;
                if (t - stoppedSince > 20000 && drive.secs + drive.count > 0) { total.drives++; saveSoon(); newDrive(); }
            } else stoppedSince = 0;
        }
        const tt = setInterval(tick, 100);
        if (tt.unref) tt.unref();
        const tempsNow = () => (demo() ? { cat: demoT.cat, gpf: demoT.gpf, o2: 612, knock: -0.8, catFrom: 'DEMO' } : temps);

        /* ---------- drawing ---------- */
        let page = 0;
        const PAGES = ['Canli', 'Katalizor', 'Istatistik'];
        const fmtT = (v) => (G.isNum(v) ? Math.round(v) + ' C' : '--');
        const mmss = (s) => Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');

        function tempBar(cv, t, x, y, w, label, v, warn, peak) {
            G.bar(cv, t, x, y, w, 70, { label, value: v, decimals: 0, unit: 'C', min: 0, max: 1000, step: 250, peak, color: GO,
                zones: [{ from: warn - 100, to: warn, color: t.warn || FIRE }, { from: warn, to: 2000, color: t.crit }] });
        }

        function drawLive(cv, t) {
            const d = car.data(), T = tempsNow(), st = now.state;
            // the state
            G.panel(cv, t, 24, 44, 760, 468, 'Burble');
            const big = st === 'on' ? 'AKTIF' : st === 'ready' ? 'HAZIR' : 'KAPALI';
            const c = st === 'on' ? FIRE : st === 'ready' ? GO : t.dim;
            if (st === 'on') cv.roundRect(64, 104, 680, 150, 18, withAlpha(FIRE, 0.16));
            cv.text(big, 404, 216, 104, c, { align: 'center', font: 'bold', spacing: 4 });
            cv.text(st === 'on' ? 'gaz birakildi, burble calisiyor' : st === 'ready' ? 'gazi birakinca burble calisir' : 'bu surus modunda burble kapali',
                404, 290, 26, t.dim, { align: 'center', font: 'bold' });
            // the three conditions
            const pills = [
                ['MOD ' + (MODE_TEXT[now.mode] || '--'), now.cond.mode],
                ['DEVIR ' + (G.isNum(d.rpm) ? Math.round(d.rpm) : '--'), now.cond.rpm],
                ['GAZ ' + (G.isNum(now.pedal) ? Math.round(now.pedal) + '%' : '--'), now.cond.pedal],
            ];
            pills.forEach(([txt, ok], i) => G.pill(cv, t, 64 + i * 232, 340, 216, 56, txt, { color: ok ? GO : t.dim, size: 22, spacing: 1 }));
            cv.text('Bu surus: ' + drive.count + ' burble, ' + mmss(drive.secs) + ' sure', 64, 468, 24, t.text, { font: 'bold' });

            // the catalyst
            G.panel(cv, t, 808, 44, 768, 468, 'Katalizor');
            tempBar(cv, t, 840, 110, 700, 'Katalizor cikisi', T.cat, settings.get('catWarn'), drive.catPeak);
            tempBar(cv, t, 840, 230, 700, 'Partikul filtresi', T.gpf, settings.get('gpfWarn'), drive.gpfPeak);
            const hot = G.isNum(T.cat) && T.cat >= settings.get('catWarn'), warm = G.isNum(T.cat) && T.cat >= settings.get('catWarn') - 100;
            const recent = Date.now() - drive.lastBurble < 60000;
            const msg = hot ? 'KATALIZOR COK SICAK: burble yapmadan sakin surun'
                : warm && recent ? 'Katalizor isindi: birkac dakika sakin surun'
                    : G.isNum(T.cat) ? 'Sicaklik normal' : link.available ? 'Motor beyni cevap vermiyor' : 'Teshis baglantisi yok';
            cv.text(msg, 840, 400, 26, hot ? t.crit : warm && recent ? (t.warn || FIRE) : G.isNum(T.cat) ? GO : t.dim, { font: 'bold' });
            cv.text('Motor beyninin hesapladigi deger (' + (T.catFrom || '--') + ')', 840, 468, 20, t.dim, { font: 'bold' });
        }

        function drawCat(cv, t) {
            const d = car.data(), T = tempsNow();
            G.panel(cv, t, 24, 44, 1552, 468, 'Katalizor ve motor');
            const rows = [
                ['Katalizor cikisi (simdi)', fmtT(T.cat)],
                ['Katalizor, bu surusun en yuksegi', fmtT(drive.catPeak)],
                ['Katalizor uyari ustunde', mmss(drive.catOver)],
                ['Partikul filtresi (simdi / en yuksek)', fmtT(T.gpf) + ' / ' + fmtT(drive.gpfPeak)],
                ['Katalizor oksijen depolama (sagligi)', G.isNum(T.o2) ? Math.round(T.o2) + ' mg' : '--'],
                ['Vuruntu adaptasyonu', G.isNum(T.knock) ? T.knock.toFixed(1) + ' derece' : '--'],
                ['Su / yag sicakligi', fmtT(d.coolant) + ' / ' + fmtT(d.oil)],
            ];
            rows.forEach(([k, v], i) => {
                const col = i < 4 ? 0 : 1, row = i < 4 ? i : i - 4, x = 64 + col * 776, y = 120 + row * 96;
                cv.text(k.toUpperCase(), x, y, 18, t.dim, { font: 'bold', spacing: 1.5 });
                cv.text(v, x, y + 50, 40, v === '--' || v === '-- / --' ? t.dim : t.text, { font: 'num' });
            });
            cv.text('Oksijen depolama zamanla duser; ani dusus katalizorun zarar gordugunu gosterebilir.', 840, 476, 18, t.dim, { font: 'bold' });
        }

        function drawStats(cv, t) {
            G.panel(cv, t, 24, 44, 760, 468, 'Bu surus');
            G.panel(cv, t, 808, 44, 768, 468, 'Tum suruslar');
            const box = (x, y, label, v, unit) => {
                cv.text(label.toUpperCase(), x, y, 18, t.dim, { font: 'bold', spacing: 1.5 });
                const w = cv.text(v, x, y + 58, 52, t.text, { font: 'num' });
                if (unit) cv.text(unit, x + w + 8, y + 58, 24, t.dim, { font: 'bold' });
            };
            const cur = on && counted ? (Date.now() - onSince) / 1000 : 0;
            const mins = Math.round((Date.now() - drive.start) / 60000);
            box(64, 120, 'Burble sayisi', String(drive.count));
            box(404, 120, 'Burble suresi', mmss(drive.secs));
            box(64, 260, 'En uzun', Math.max(drive.longest, cur).toFixed(1), 'sn');
            box(404, 260, 'Katalizor en yuksek', fmtT(drive.catPeak));
            cv.text('Surus suresi ' + mins + ' dk', 64, 468, 22, t.dim, { font: 'bold' });
            box(848, 120, 'Burble sayisi', String(total.count));
            box(1188, 120, 'Burble suresi', mmss(total.secs));
            box(848, 260, 'En uzun', Math.max(total.longest, cur).toFixed(1), 'sn');
            box(1188, 260, 'Katalizor rekoru', fmtT(total.catPeak));
            cv.text(total.drives + ' surus kaydedildi', 848, 468, 22, t.dim, { font: 'bold' });
        }

        function header(cv, t) { G.frame(cv, t, PAGES, page, [demo() && { text: 'DEMO' }]); }

        async function render() {
            const t = ctx.theme(), cv = ctx.canvas(W, H).clear(t.bg);
            [drawLive, drawCat, drawStats][page](cv, t);
            header(cv, t);
            await ui.image('MAIN_GFX', cv);
        }

        const go = (i) => { page = (i + PAGES.length) % PAGES.length; return render(); };
        ui.onClick('BTN_PAGE', () => go(page + 1));
        ui.onClick('BTN_PREV', () => go(page - 1));
        ui.onClick('BTN_ACTION', () => { if (drive.count) { total.drives++; saveSoon(); } newDrive(); return render(); });
        ctx.onTab((i) => i !== page && go(i));

        if (ctx.settingsRow) {
            const { qrLogSheet } = require('./kit/qrlog');
            ctx.settingsRow({
                label: 'Teshis (QR)', value: 'Motor beyninin ham cevaplari, telefon kamerasi icin',
                open: () => qrLogSheet({ title: 'Burble teshis', plain: true, app: 'Burble', version: ctx.spec.version,
                    text: () => ['Teshis baglantisi: ' + (link.available ? 'var' : link.error || 'yok'),
                        'Surus modu: ' + (extra.live.mode || '--') + ', pedal: ' + (G.isNum(extra.live.pedal) ? extra.live.pedal.toFixed(1) : '--'),
                        ''].concat(Object.keys(rd.raws).map((k) => {
                        const r = rd.raws[k];
                        return k + ': ' + (r.ok ? r.value.toFixed(1) : r.why) + (r.bytes ? '  [' + r.bytes + ']' : '');
                    })).join('\n'),
                    help: ['Telefon kamerasini koda tutun.'] }),
            });
        }

        ctx.loop('MAIN', 10, render);
        render().then(() => log.info('first frame done')).catch((e) => log.warn('first render: ' + e));
    },
});

module.exports = { modeOf };
