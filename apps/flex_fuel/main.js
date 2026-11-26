'use strict';
/**
 * Flex Fuel - how much fuel is in the tank and how much of it is ethanol.
 *
 *   Fuel page   : tank level (litres, % of the tank size in Settings, range), ethanol % of the fuel,
 *                 the engine unit's own tank reading and adapted fuel quality, where each value came from.
 *   Blend page  : the next fill-up - how many litres of E85 and of normal petrol give the ethanol you
 *                 want (Settings), and the most / least ethanol a full tank can reach from here.
 *   Katalizor page: the catalyst / particulate filter temperature models (DME 5896 / 582F / OBD 3C, 579B) with
 *                 warnings, catalyst oxygen storage (5433, its health), knock adaptation (554A), coolant and oil.
 *   Refuels page: each fill-up the app saw (the tank went up by 4 l or more), with the ethanol before
 *                 and the ethanol the engine unit settled on afterwards.
 *
 * Where the values come from (nothing is written to the car, every request is a read):
 *   - instrument cluster over SOME/IP, sent by the car on its own:
 *       KombiIF.statusRangeTankStatus { fluidLevelFuelTank (l), range (km), ...LeftHand / RightHand }
 *   - engine unit (DME, 0x12) over UDS ReadDataByIdentifier through the head unit's TASU link
 *     (kit/readonly-diag.js refuses anything but reads):
 *       550D  PROZENT_ALK_KRST   ethanol in the fuel, u8 x 100/255 %
 *       583B  IKTFS              fuel tank level, l
 *       5949 / 594A              left / right half of a saddle tank, u8 x 0.5 l
 *       5776  fuel quality adapted, u8 / 256 (0 = RON 98, 1 = RON 91)
 *     and OBD-II PID 52 (ethanol fuel %) as a fallback.
 *
 * The ethanol value is what the engine unit works with. On a car with a flex fuel kit (sensor + CAN
 * analyser) and a flex-fuel tune it follows the sensor; on a stock engine unit it is its own estimate
 * or a fixed value - Settings > Diagnostics shows the raw replies to check it against your tuning app.
 */
const fs = require('fs');
const path = require('path');
const mgu = require('./kit/mgu');
const { withAlpha } = require('./kit/canvas');
const G = require('./kit/gauges');
const { ReadOnlyDiag } = require('./kit/readonly-diag');
const { DidReader } = require('./kit/dids');

const W = 1600, H = 520;
const DME = 0x12;
const KOMBI = 'de.bmw.infotainment.KombiIF', CDS = 'de.bmw.infotainment.vehicle.CDS';
const GO = '#2fd27a';
const REFUEL_STEP = 4;            // l: the tank went up by this much -> a fill-up
const LOG_MAX = 30;
const DAY = 86400000;
const DEMO_LOG = [
    { at: Date.now() - 2 * DAY, from: 9.5, to: 57.0, ethBefore: 31, ethAfter: 38 },
    { at: Date.now() - 9 * DAY, from: 14.2, to: 58.1, ethBefore: 12, ethAfter: 31 },
    { at: Date.now() - 17 * DAY, from: 11.0, to: 56.4, ethBefore: 5, ethAfter: 12 },
];

/* what is read from the engine unit: candidates, best first (kit/dids.js) */
const ETH_DME = { did: '550D', bytes: 1, factor: 100 / 255, min: 0, max: 100 };
const ETH_OBD = { obd: '52', bytes: 1, factor: 100 / 255, min: 0, max: 100 };
const DME_TANK = [{ did: '583B', bytes: 1, min: 0, max: 120 }];
const DME_TANK_L = [{ did: '5949', bytes: 1, factor: 0.5, min: 0, max: 100 }];
const DME_TANK_R = [{ did: '594A', bytes: 1, factor: 0.5, min: 0, max: 100 }];
const QUALITY = [{ did: '5776', bytes: 1, factor: 1 / 256, min: 0, max: 1.01 }];
/* catalyst page: the engine unit's temperature models (as Live Data reads them) */
const TEMP = { bytes: 2, signed: true, factor: 0.1, offset: -273.14, min: -40, max: 1200 };
const CAT = [Object.assign({ did: '5896' }, TEMP), Object.assign({ did: '582F' }, TEMP), { obd: '3C', bytes: 2, factor: 0.1, offset: -40, min: -40, max: 1200 }];
const GPF = [Object.assign({ did: '579B' }, TEMP)];
const O2 = [{ did: '5433', bytes: 2, factor: 0.1, min: 0.1, max: 6000 }];
const KNOCK = [{ did: '554A', bytes: 2, signed: true, factor: 0.1, min: -30, max: 30 }];
const ENGINE_T = { bytes: 1, offset: -48, min: -40, max: 200 };

/**
 * The next fill-up. v0 litres in the tank with e0 % ethanol, cap the tank size, e85 / pump the ethanol in the
 * two fuels at the station, target the % wanted with a full tank. Returns { e85, pump, reach, min, max, room }:
 * litres of each to fill up, the % that gives (the target, or the nearest a full tank can reach), the range.
 */
function blend(v0, e0, cap, e85, pump, target) {
    const room = Math.max(0, cap - v0);
    const min = (v0 * e0 + room * pump) / cap, max = (v0 * e0 + room * e85) / cap;
    if (e85 <= pump || room < 0.5) return { e85: 0, pump: room, reach: min, min, max, room };
    let x = (target * cap - v0 * e0 - pump * room) / (e85 - pump);
    x = G.clamp(x, 0, room);
    return { e85: x, pump: room - x, reach: (v0 * e0 + x * e85 + (room - x) * pump) / cap, min, max, room };
}

/** demo values that move a little, so the screen looks alive on the PC preview / without a car */
function demoData(t) {
    const s = t / 1000;
    const tank = 31.4 - (s % 600) * 0.004;
    return {
        tank, range: tank * 11.8, tankL: tank * 0.46, tankR: tank * 0.54, dmeTank: Math.round(tank),
        eth: 38 + Math.sin(s / 40) * 1.5, ethFrom: 'DEMO', quality: 0.06, running: true,
        cat: 640 + Math.sin(s / 9) * 140, catFrom: 'DEMO', gpf: 600 + Math.sin(s / 13) * 110, o2: 612, knock: -0.8, coolant: 92, oil: 104,
    };
}

mgu.run({
    async start(ctx) {
        const { ui, settings, log } = ctx;

        /* ---------- links to the car ---------- */
        const link = new ReadOnlyDiag(ctx.signals, log);
        link.init().catch((e) => log.warn('diagnostic link: ' + e));
        const rd = new DidReader(link, { ecu: DME });

        const live = { tank: null, range: null, tankL: null, tankR: null, kombiAt: 0, eth: null, ethFrom: '', ethAt: 0,
            dmeTank: null, dmeL: null, dmeR: null, quality: null, running: null,
            cat: null, catFrom: '', gpf: null, o2: null, knock: null, coolant: null, oil: null };
        const peak = { cat: null, gpf: null, catOver: 0, since: Date.now() };
        let kombi = null;
        ctx.signals.watch(KOMBI, '1', {
            statusRangeTankStatus: (v) => {
                if (!v) return;
                const ok = (x, max) => (G.isNum(x) && x < max ? x : null);
                live.tank = ok(v.fluidLevelFuelTank, 255);
                live.tankL = ok(v.fluidLevelFuelTankLeftHand, 255);
                live.tankR = ok(v.fluidLevelFuelTankRightHand, 255);
                live.range = ok(v.range, 4095);
                live.kombiAt = Date.now();
                if (G.isNum(live.tank)) seen(live.tank);
            },
        }, log, { pollMs: 10000 }).then((s) => { kombi = s; });
        ctx.signals.watch(CDS, '1', {
            statusEngineStatus: (v) => {
                const r = v && v.statusEngineRunDrive;
                const run = r === 2 || r === 'MOTOR_LAEUFT' ? true : r === 0 || r === 'MOTOR_AUS' ? false : live.running;
                // a new engine start: the peaks start again
                if (run && live.running === false) Object.assign(peak, { cat: null, gpf: null, catOver: 0, since: Date.now() });
                live.running = run;
            },
            statusEngineTemperature: (v) => {
                const ok = (x) => (G.isNum(x) && x !== 255 ? x - 48 : null);
                live.coolant = ok(v && v.temperatureEngineDrive); live.oil = ok(v && v.temperatureEngineOilDrive);
            },
        }, log);

        const demo = () => settings.get('demo') === 'on'
            || (settings.get('demo') === 'auto' && !link.available && !(kombi && kombi.available));
        const data = () => (demo() ? demoData(Date.now()) : live);

        /* ---------- reading the engine unit (one request at a time, every 3 s) ---------- */
        const ethCandidates = () => {
            const s = settings.get('source');
            return s === 'dme' ? [ETH_DME] : s === 'obd' ? [ETH_OBD] : [ETH_DME, ETH_OBD];
        };
        /*
         * One question at a time. The tank level (583B) goes first every round: it always answers when the engine
         * unit is awake, so it tells awake from asleep. A value that gets no answer 3 times in a row is asked only
         * every 20th round after that, so it can't hold up the others; a short timeout for the same reason.
         */
        let slow = 0;
        const fails = {};
        const dmeState = { lastOk: 0, everOk: false };
        async function ask(name, list) {
            if ((fails[name] || 0) >= 3 && slow % 20 !== 0) return undefined;     // resting: keep the old value
            const v = await rd.value(name, list.map((c) => Object.assign({ timeoutMs: 1500 }, c)));
            if (v === null) {
                const r = rd.raws['18:' + DidReader.label(list[list.length - 1])];
                if (r && r.why === 'no reply') fails[name] = (fails[name] || 0) + 1;
            } else { fails[name] = 0; dmeState.lastOk = Date.now(); dmeState.everOk = true; }
            return v;
        }
        const keep = (v, old) => (v === undefined ? old : v);
        async function poll() {
            if (!link.available) return;
            live.dmeTank = keep(await ask('dmeTank', DME_TANK), live.dmeTank);
            if (!G.isNum(live.tank) && G.isNum(live.dmeTank)) seen(live.dmeTank);
            const awake = Date.now() - dmeState.lastOk < 15000;
            if (!awake && slow++ % 3) return;          // asleep: just keep knocking with the tank level
            const list = ethCandidates();
            const e = await ask('eth', list);
            if (G.isNum(e)) {
                live.eth = e; live.ethAt = Date.now();
                live.ethFrom = list[rd.pick.eth || 0].obd ? 'OBD PID 52' : 'DME 550D';
            }
            const c = keep(await ask('cat', CAT), live.cat);
            live.cat = c; live.catFrom = c === null ? '' : CAT[rd.pick.cat || 0].obd ? 'OBD 3C' : 'DME ' + CAT[rd.pick.cat || 0].did;
            if (slow % 2 === 0) live.gpf = keep(await ask('gpf', GPF), live.gpf);
            if (slow++ % 5) return;
            live.quality = keep(await ask('quality', QUALITY), live.quality);
            live.o2 = keep(await ask('o2', O2), live.o2);
            live.knock = keep(await ask('knock', KNOCK), live.knock);
            live.dmeL = keep(await ask('dmeL', DME_TANK_L), live.dmeL);
            live.dmeR = keep(await ask('dmeR', DME_TANK_R), live.dmeR);
        }
        let polling = false;
        const pollTimer = setInterval(() => {
            if (polling) return;
            polling = true;
            poll().catch((e) => log.warn('poll: ' + e)).then(() => { polling = false; });
        }, 3000);
        if (pollTimer.unref) pollTimer.unref();

        /* ---------- refuelling log (data/refuels.json) ---------- */
        const FILE = path.join(ctx.dataDir, 'refuels.json');
        let store = { last: null, log: [] };
        try { store = Object.assign(store, JSON.parse(fs.readFileSync(FILE, 'utf8'))); } catch (e) { /* first start */ }
        const save = () => { try { fs.writeFileSync(FILE, JSON.stringify(store)); } catch (e) { log.warn('save: ' + e); } };
        let saveTimer = null;
        const saveSoon = () => { if (!saveTimer) saveTimer = setTimeout(() => { saveTimer = null; save(); }, 5000); };
        process.on('exit', () => { if (saveTimer) save(); });

        /** a tank reading: a rise of REFUEL_STEP litres or more since the last one is a fill-up */
        function seen(l) {
            const last = store.last;
            if (last && l - last.l >= REFUEL_STEP) {
                store.log.unshift({ at: Date.now(), from: last.l, to: l, ethBefore: G.isNum(live.eth) ? live.eth : null, ethAfter: null });
                store.log.length = Math.min(store.log.length, LOG_MAX);
                log.info('fill-up: ' + last.l.toFixed(1) + ' -> ' + l.toFixed(1) + ' l');
            }
            store.last = { l, at: Date.now() };
            saveSoon();
        }
        // the ethanol after a fill-up: what the engine unit says 15 min after it (the new fuel has mixed and reached it)
        const afterTimer = setInterval(() => {
            const f = store.log[0];
            if (f && f.ethAfter === null && Date.now() - f.at > 15 * 60000 && G.isNum(live.eth) && live.ethAt > f.at) {
                f.ethAfter = live.eth; saveSoon();
            }
        }, 30000);
        if (afterTimer.unref) afterTimer.unref();

        /* ---------- drawing ---------- */
        let page = 0;
        const PAGES = ['Yakit', 'Karisim', 'Dolumlar', 'Katalizor'];
        const cap = () => settings.get('capacity') || 59;
        const tankOf = (d) => (G.isNum(d.tank) ? d.tank : G.isNum(d.dmeTank) ? d.dmeTank : null);
        const pct = (l) => (G.isNum(l) ? G.clamp(l / cap() * 100, 0, 100) : null);
        const eName = (e) => (G.isNum(e) ? 'E' + Math.round(e) : '--');

        function drawFuel(cv, t) {
            const d = data(), l = tankOf(d), p = pct(l), low = G.isNum(l) && l <= settings.get('warnLow');

            // tank
            G.panel(cv, t, 24, 44, 500, 468, 'Yakit deposu');
            G.ring(cv, t, 274, 250, 150, { value: p, max: 100, decimals: 0, unit: '%', thick: 26,
                color: low ? t.crit : t.accent });
            cv.text(G.isNum(l) ? l.toFixed(1) + ' l  /  ' + cap() + ' l' : 'depo verisi bekleniyor', 274, 448, 26,
                G.isNum(l) ? t.text : t.dim, { align: 'center', font: 'bold' });
            cv.text(G.isNum(d.range) ? 'MENZIL  ' + Math.round(d.range) + ' KM' : 'MENZIL  --', 274, 486, 22,
                low ? t.crit : t.dim, { align: 'center', font: 'bold', spacing: 1.5 });

            // ethanol
            G.panel(cv, t, 548, 44, 500, 468, 'Yakittaki etanol');
            const e = d.eth;
            G.ring(cv, t, 798, 250, 150, { value: e, max: 100, decimals: 0, unit: '%', thick: 26, color: GO });
            cv.text(G.isNum(e) || link.available === false || demo() ? eName(e) : '', 798, 452, 40, G.isNum(e) ? GO : t.dim, { align: 'center', font: 'bold', spacing: 2 });
            if (G.isNum(e) || !link.available || demo()) {
                cv.text(G.isNum(e) ? 'KAYNAK: ' + d.ethFrom : 'TESHIS BAGLANTISI YOK', 798, 486, 20, t.dim, { align: 'center', font: 'bold', spacing: 1.5 });
            } else {
                // the engine unit answers other values but not this one: say what it said
                const why = (k) => { const r = rd.raws['18:' + k]; return !r ? 'henuz sorulmadi' : (r.why || 'bekleniyor') + (r.bytes ? ' [' + r.bytes + ']' : ''); };
                const awake = Date.now() - dmeState.lastOk < 15000;
                cv.text(awake ? 'MOTOR BEYNI ETANOL DEGERI VERMIYOR' : dmeState.everOk ? 'MOTOR BEYNI UYUDU: MOTORU CALISTIRIN'
                    : 'MOTOR BEYNINE ULASILAMIYOR: MOTOR CALISIYOR MU?', 798, 456, 18, t.warn || '#ff9f1a', { align: 'center', font: 'bold', spacing: 1 });
                cv.text('550D: ' + why('550D'), 798, 480, 16, t.dim, { align: 'center', font: 'bold' });
                cv.text('PID 52: ' + why('OBD 52'), 798, 502, 16, t.dim, { align: 'center', font: 'bold' });
            }

            // details
            G.panel(cv, t, 1072, 44, 504, 468, 'Detaylar');
            const rows = [
                ['Depodaki etanol', G.isNum(l) && G.isNum(e) ? (l * e / 100).toFixed(1) + ' l' : '--'],
                ['Depodaki benzin', G.isNum(l) && G.isNum(e) ? (l * (1 - e / 100)).toFixed(1) + ' l' : '--'],
                ['Depo sol / sag', G.isNum(d.tankL) && G.isNum(d.tankR) && G.isNum(l) && Math.abs(d.tankL + d.tankR - l) <= 5 ? d.tankL.toFixed(0) + ' / ' + d.tankR.toFixed(0) + ' l'
                    : G.isNum(d.dmeL) && G.isNum(d.dmeR) && (!G.isNum(l) || Math.abs(d.dmeL + d.dmeR - l) <= 5) ? d.dmeL.toFixed(1) + ' / ' + d.dmeR.toFixed(1) + ' l' : '--'],
                ['Depo (motor beyni)', G.isNum(d.dmeTank) ? d.dmeTank.toFixed(0) + ' l' : '--'],
                ['Yakit kalitesi (adapte)', G.isNum(d.quality) ? 'RON ' + (98 - 7 * d.quality).toFixed(1) : '--'],
                ['Bos alan', G.isNum(l) ? Math.max(0, cap() - l).toFixed(1) + ' l' : '--'],
            ];
            rows.forEach(([k, v], i) => {
                const y = 132 + i * 62;
                cv.text(k.toUpperCase(), 1096, y, 18, t.dim, { font: 'bold', spacing: 1.5 });
                cv.text(v, 1552, y + 4, 32, v === '--' ? t.dim : t.text, { align: 'right', font: 'num' });
                if (i < rows.length - 1) cv.fillRect(1096, y + 24, 456, 1, withAlpha(t.tick, 0.3));
            });
        }

        function drawBlend(cv, t) {
            const d = data(), l = tankOf(d), e0 = d.eth, C = cap();
            const target = settings.get('target'), e85 = settings.get('e85'), pump = settings.get('pump');
            G.panel(cv, t, 24, 44, 1552, 468, 'Sonraki dolum: tam depoda E' + target);
            if (!G.isNum(l) || !G.isNum(e0)) {
                cv.text('Depo seviyesi ve etanol orani bekleniyor...', 800, 290, 30, t.dim, { align: 'center', font: 'bold' });
                return;
            }
            const b = blend(l, e0, C, e85, pump, target);
            // the two amounts
            const box = (x, label, v, c) => {
                cv.text(label, x, 140, 22, t.dim, { font: 'bold', spacing: 2 });
                const w = cv.text(v.toFixed(1), x, 236, 96, c, { font: 'num' });
                cv.text('l', x + w + 10, 236, 36, t.dim);
            };
            box(64, 'E85 (' + e85 + ' %)', b.e85, GO);
            box(464, 'BENZIN (E' + pump + ')', b.pump, t.text);
            // the tank as it would be: a bar from now to full, split in what is in, E85 and petrol
            const x0 = 64, x1 = 1536, y = 300, h = 46, X = (v) => x0 + (x1 - x0) * G.clamp(v / C, 0, 1);
            cv.roundRect(x0, y, x1 - x0, h, 8, withAlpha('#d4d8de', 0.2));
            cv.fillRect(x0, y, X(l) - x0, h, '#2a8cff');
            cv.fillRect(X(l), y, X(l + b.e85) - X(l), h, GO);
            cv.fillRect(X(l + b.e85), y, X(l + b.e85 + b.pump) - X(l + b.e85), h, withAlpha('#ffffff', 0.55));
            cv.text('DEPODA ' + l.toFixed(1) + ' L (' + eName(e0) + ')', x0, y + h + 34, 20, '#2a8cff', { font: 'bold', spacing: 1 });
            cv.text('+ E85', X(l), y + h + 34, 20, GO, { font: 'bold', spacing: 1 });
            if (b.pump >= 1) cv.text('+ BENZIN', X(l + b.e85), y + h + 34, 20, t.text, { font: 'bold', spacing: 1 });
            cv.text('TAM ' + C + ' L', x1, y + h + 34, 20, t.dim, { align: 'right', font: 'bold', spacing: 1 });
            // the result
            const hit = Math.abs(b.reach - target) < 0.5;
            cv.text('SONUC', 1000, 140, 22, t.dim, { font: 'bold', spacing: 2 });
            cv.text(eName(b.reach), 1000, 236, 96, hit ? GO : t.warn, { font: 'bold' });
            cv.text(hit ? 'hedefe ulasildi' : b.reach < target ? 'tam depoyla simdi ulasilabilecek en yuksek oran' : 'tam depoyla simdi ulasilabilecek en dusuk oran',
                1000, 274, 22, hit ? t.dim : t.warn, { font: 'bold' });
            cv.text('BURADAN TAM DEPO: ' + eName(b.min) + ' (SADECE BENZIN)  ILE  ' + eName(b.max) + ' (SADECE E85) ARASI', x0, 470, 20, t.dim,
                { font: 'bold', spacing: 1 });
        }

        function drawRefuels(cv, t) {
            G.panel(cv, t, 24, 44, 1552, 468, 'Uygulamanin gordugu dolumlar');
            const list = demo() && !store.log.length ? DEMO_LOG : store.log;
            if (!list.length) {
                cv.text('Henuz dolum yok: depo ' + REFUEL_STEP + ' l veya daha fazla artinca burada gorunur.', 800, 290, 26, t.dim, { align: 'center', font: 'bold' });
                return;
            }
            const p = (n) => String(n).padStart(2, '0');
            const cols = [{ label: 'TARIH', w: 360 }, { label: 'ONCE', w: 220, align: 'right' }, { label: 'SONRA', w: 220, align: 'right' },
                { label: 'EKLENEN', w: 220, align: 'right' }, { label: 'ETANOL ONCE', w: 240, align: 'right' }, { label: 'ETANOL SONRA', w: 220, align: 'right' }];
            const rows = list.slice(0, 7).map((f) => {
                const dt = new Date(f.at);
                return [p(dt.getDate()) + '.' + p(dt.getMonth() + 1) + '.' + dt.getFullYear() + '  ' + p(dt.getHours()) + ':' + p(dt.getMinutes()),
                    f.from.toFixed(1) + ' l', f.to.toFixed(1) + ' l', (f.to - f.from).toFixed(1) + ' l', eName(f.ethBefore), eName(f.ethAfter)];
            });
            G.table(cv, t, 64, 100, 1480, cols, rows, { rowH: 52, size: 26 });
        }

        /* catalyst and filter: now, peak since the engine started, time over the warning */
        const fmtT = (v) => (G.isNum(v) ? Math.round(v) + ' C' : '--');
        const mmss = (x) => Math.floor(x / 60) + ':' + String(Math.floor(x % 60)).padStart(2, '0');
        let lastPeak = Date.now();
        const peakTimer = setInterval(() => {
            const d = data(), n = Date.now(), dt = Math.min(5, (n - lastPeak) / 1000);
            lastPeak = n;
            if (G.isNum(d.cat)) { peak.cat = Math.max(peak.cat == null ? -99 : peak.cat, d.cat); if (d.cat >= settings.get('catWarn')) peak.catOver += dt; }
            if (G.isNum(d.gpf)) peak.gpf = Math.max(peak.gpf == null ? -99 : peak.gpf, d.gpf);
        }, 1000);
        if (peakTimer.unref) peakTimer.unref();

        function drawCat(cv, t) {
            const d = data(), cw = settings.get('catWarn'), gw = settings.get('gpfWarn');
            G.panel(cv, t, 24, 44, 900, 468, 'Katalizor ve partikul filtresi');
            const bar = (y, label, v, warn, pk) => G.bar(cv, t, 56, y, 836, 70, { label, value: v, decimals: 0, unit: 'C', min: 0, max: 1000, step: 250,
                peak: pk, color: GO, zones: [{ from: warn - 100, to: warn, color: t.warn || '#ff9f1a' }, { from: warn, to: 2000, color: t.crit }] });
            bar(108, 'Katalizor cikisi', d.cat, cw, peak.cat);
            bar(224, 'Partikul filtresi', d.gpf, gw, peak.gpf);
            const hot = G.isNum(d.cat) && d.cat >= cw, warm = G.isNum(d.cat) && d.cat >= cw - 100;
            cv.text(hot ? 'KATALIZOR COK SICAK: sakin surun, burble yapmayin' : warm ? 'Katalizor isiniyor' : G.isNum(d.cat) ? 'Sicaklik normal'
                : link.available ? 'Motor beyni cevap vermiyor' : 'Teshis baglantisi yok', 56, 392, 28,
                hot ? t.crit : warm ? (t.warn || '#ff9f1a') : G.isNum(d.cat) ? GO : t.dim, { font: 'bold' });
            cv.text('Motor beyninin hesapladigi deger (' + (d.catFrom || '--') + '), cizgi: motor calisinca gorulen en yuksek', 56, 470, 20, t.dim, { font: 'bold' });

            G.panel(cv, t, 948, 44, 628, 468, 'Detaylar');
            const rows = [
                ['Katalizor en yuksek', fmtT(peak.cat)],
                ['Uyari ustunde gecen sure', mmss(peak.catOver)],
                ['Oksijen depolama (saglik)', G.isNum(d.o2) ? Math.round(d.o2) + ' mg' : '--'],
                ['Vuruntu adaptasyonu', G.isNum(d.knock) ? d.knock.toFixed(1) + ' der.' : '--'],
                ['Su sicakligi', fmtT(d.coolant)],
                ['Yag sicakligi', fmtT(d.oil)],
            ];
            rows.forEach(([k, v], i) => {
                const y = 132 + i * 62;
                cv.text(k.toUpperCase(), 972, y, 18, t.dim, { font: 'bold', spacing: 1.5 });
                cv.text(v, 1552, y + 4, 32, v === '--' ? t.dim : t.text, { align: 'right', font: 'num' });
                if (i < rows.length - 1) cv.fillRect(972, y + 24, 580, 1, withAlpha(t.tick, 0.3));
            });
        }

        function header(cv, t) {
            const d = data(), hot = G.isNum(d.cat) && d.cat >= settings.get('catWarn');
            G.frame(cv, t, PAGES, page, [hot && { text: 'KATALIZOR SICAK', color: 'crit' }, demo() && { text: 'DEMO' }]);
        }

        async function render() {
            const t = ctx.theme(), cv = ctx.canvas(W, H).clear(t.bg);
            [drawFuel, drawBlend, drawRefuels, drawCat][page](cv, t);
            header(cv, t);
            await ui.image('MAIN_GFX', cv);
        }

        const go = (i) => { page = (i + PAGES.length) % PAGES.length; return render(); };
        ui.onClick('BTN_PAGE', () => go(page + 1));
        ui.onClick('BTN_PREV', () => go(page - 1));
        ctx.onTab((i) => i !== page && go(i));

        /** Settings > Diagnostics: the raw replies of the engine unit, to check the ethanol value */
        if (ctx.settingsRow) {
            const { qrLogSheet } = require('./kit/qrlog');
            ctx.settingsRow({
                label: 'Teshis (QR)', value: 'Motor beyninin ham cevaplari, telefon kamerasi icin',
                open: () => qrLogSheet({ title: 'Flex Fuel teshis', plain: true, app: 'Flex Fuel', version: ctx.spec.version,
                    text: () => ['Teshis baglantisi: ' + (link.available ? 'var' : link.error || 'yok'),
                        'Gosterge depo sinyali: ' + (kombi && kombi.available ? 'var' : 'yok'),
                        'Motor beyni son cevap: ' + (dmeState.everOk ? Math.round((Date.now() - dmeState.lastOk) / 1000) + ' sn once' : 'hic'),
                        ''].concat(Object.keys(rd.raws).map((k) => {
                        const r = rd.raws[k];
                        return k + ': ' + (r.ok ? r.value.toFixed(2) : r.why) + (r.bytes ? '  [' + r.bytes + ']' : '');
                    })).join('\n'),
                    help: ['Telefon kamerasini koda tutun.'] }),
            });
        }

        ctx.loop('MAIN', 4, render);
        render().then(() => log.info('first frame done')).catch((e) => log.warn('first render: ' + e));
    },
});

module.exports = { blend };
