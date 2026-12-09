/* ================================================================
   Parrot Flap — P2P-дуэль без границ
   Чистый JS (ES2020+), Canvas 2D, сеть — WebRTC через Trystero.
   Никакого собственного сервера: только статика + публичные релеи.

   Сетевые техники (кратко):
   • Client-Side Prediction — свой попугай симулируется мгновенно.
   • Snapshot Interpolation — соперник рисуется на ~100 мс в прошлом.
   • RTT через room.ping() — пинг в HUD и адаптивный буфер.
   • Rollback — история состояний + пересчёт при позднем событии смерти.
   • Два класса трафика: позиции (seq + отбрасывание устаревших) и
     критические события (reliable-семантика: ack + дедупликация).
   • Heartbeat каждые 2 с, таймаут 5 с, реконнект до 10 с.
   ================================================================ */
(function () {
  'use strict';

  /* ============================ утилиты ============================ */

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const TAU = Math.PI * 2;
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const lerp = (a, b, t) => a + (b - a) * t;
  const smooth = t => t * t * (3 - 2 * t);
  const now = () => Date.now();
  const rand = (a, b) => a + Math.random() * (b - a);
  const pick = arr => arr[(Math.random() * arr.length) | 0];

  function hashString(str) {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  // mulberry32: быстрый детерминированный ГПСЧ. Одинаковый seed + индекс
  // трубы → одинаковая труба на обоих клиентах, без передачи геометрии.
  function mulberry32(a) {
    return function () {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function pipeRandom(seed, index) {
    return mulberry32((seed ^ Math.imul(index + 1, 0x9e3779b1)) >>> 0);
  }

  function loadJSON(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : fallback;
    } catch (err) {
      return fallback;
    }
  }

  function saveJSON(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (err) {
      /* приватный режим — просто живём без сохранения */
    }
  }

  // Единая дата для «Вызова дня» — UTC, чтобы seed совпадал у всех.
  function todayUTC() {
    return new Date().toISOString().slice(0, 10);
  }

  function formatDate(ts) {
    try {
      return new Date(ts).toLocaleDateString('ru-RU', {
        day: '2-digit',
        month: '2-digit',
        hour: '2-digit',
        minute: '2-digit'
      });
    } catch (err) {
      return '';
    }
  }

  function hexToRgb(hex) {
    const h = hex.replace('#', '');
    return [
      parseInt(h.slice(0, 2), 16),
      parseInt(h.slice(2, 4), 16),
      parseInt(h.slice(4, 6), 16)
    ];
  }

  const rgb = (c, a = 1) => `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a})`;
  const mixRgb = (a, b, t) => [
    lerp(a[0], b[0], t),
    lerp(a[1], b[1], t),
    lerp(a[2], b[2], t)
  ];

  /* ======================= конфигурация мира ======================= */

  // Ширина мира динамическая: канвас растягивается на весь экран,
  // высота мира фиксирована (700), поэтому VW = ширина_экрана / масштаб.
  let VW = 400;
  const VH = 700;
  const GROUND_Y = 618;
  // Позиция птицы по X подстраивается под ширину мира: на широком экране
  // она дальше от левого края, чтобы был виден обзор впереди.
  let BIRD_X = 118;
  const BIRD_R = 13;

  const GRAVITY = 1500;
  const FLAP_V = -430;
  const MAX_FALL = 900;

  const PIPE_W = 66;
  const GAP = 158;
  const SPACING = 232;
  const SPEED = 142;
  const FIRST_PIPE = 430;

  const FIXED_DT = 1 / 120;
  const STEP_MS = 1000 / 120;

  const MODE_TARGETS = { last: 1, sync: 1, bo3: 3, bo5: 5, bo7: 7 };
  const MODE_NAMES = {
    last: 'Кто последний',
    sync: 'Синхронные трубы',
    bo3: 'Best of 3',
    bo5: 'Best of 5',
    bo7: 'Best of 7'
  };

  const APP_ID = 'parrotflap.p2p.duel.v1';
  // Публичные MQTT-релеи для сигнализации WebRTC. test.mosquitto.org
  // из списка Trystero убран: он часто недоступен и засорял консоль.
  const SIGNAL_RELAYS = [
    'wss://broker.emqx.io:8084/mqtt',
    'wss://broker.hivemq.com:8884/mqtt',
    'wss://public:public@public.cloud.shiftr.io'
  ];
  const RELAY_CONFIG = {
    urls: SIGNAL_RELAYS,
    redundancy: 3,
    warnOnRelayFailure: false
  };

  const STUN_SERVERS = [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
    { urls: 'stun:stun.cloudflare.com:3478' }
  ];

  function buildTurnConfig(settings) {
    const raw = settings && settings.turnUrl ? String(settings.turnUrl).trim() : '';
    if (!raw) return null;
    const urls = raw.split(/[\s,]+/).map(s => s.trim()).filter(Boolean);
    if (!urls.length) return null;
    const entry = { urls };
    if (settings.turnUser) entry.username = String(settings.turnUser);
    if (settings.turnPass) entry.credential = String(settings.turnPass);
    return [entry];
  }
  const SETTINGS_KEY = 'parrotflap.settings.v2';
  const LB_KEY = 'parrotflap.lb.v2';

  const DEFAULT_SETTINGS = {
    theme: 'dark',
    muted: false,
    species: 'ara',
    name: '',
    effects: true,
    trail: 'species',
    frame: 'none',
    haptics: true,
    turnUrl: '',
    turnUser: '',
    turnPass: ''
  };

  /* ============================ звук ============================== */

  class AudioManager {
    constructor(settings) {
      this.settings = settings;
      this.ctx = null;
      this.master = null;
      this.sfxBus = null;
      this.musicBus = null;
      this.noiseBuf = null;
      this.musicOn = false;
      this.samples = {};
      this.rawSamples = {};
      this.samplesLoading = false;
      this.samplesLoaded = false;
      this.bgm = document.getElementById('bgm');
      if (this.bgm) {
        this.bgm.loop = true;
        this.bgm.volume = settings.muted ? 0 : 0.3;
      }
      // Начинаем качать flap/defeat сразу, чтобы к первому тапу
      // играли именно файлы, а не синтезированные аналоги.
      this.prefetch();
    }

    prefetch() {
      const urls = { flap: 'sounds/flap.mp3', defeat: 'sounds/defeat.mp3' };
      for (const key in urls) {
        this.rawSamples[key] = fetch(urls[key])
          .then(res => (res && res.ok ? res.arrayBuffer() : null))
          .catch(() => null);
      }
    }

    ensure() {
      if (this.ctx) {
        if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
        return this.ctx;
      }
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      try {
        this.ctx = new AC();
      } catch (err) {
        return null;
      }
      this.master = this.ctx.createGain();
      this.master.gain.value = this.settings.muted ? 0 : 0.65;
      this.master.connect(this.ctx.destination);

      this.sfxBus = this.ctx.createGain();
      this.sfxBus.gain.value = 0.95;
      this.sfxBus.connect(this.master);

      this.musicBus = this.ctx.createGain();
      this.musicBus.gain.value = 0.0;
      this.musicBus.connect(this.master);

      this.loadSamples();
      return this.ctx;
    }

    setMuted(muted) {
      this.settings.muted = muted;
      if (this.bgm) this.bgm.volume = muted ? 0 : 0.3;
      if (!this.ctx) return;
      const t = this.ctx.currentTime;
      this.master.gain.cancelScheduledValues(t);
      this.master.gain.setTargetAtTime(muted ? 0 : 0.65, t, 0.08);
    }

    // Звуки из папки sounds/. Если fetch/decode не удался (например, file://
    // с запретом CORS), остаются синтезированные аналоги.
    async loadSamples() {
      if (this.samplesLoading || this.samplesLoaded) return;
      this.samplesLoading = true;
      const ctx = this.ctx;
      if (!ctx) {
        this.samplesLoading = false;
        return;
      }
      const list = [
        ['flap', 'sounds/flap.mp3'],
        ['defeat', 'sounds/defeat.mp3']
      ];
      for (const [key, url] of list) {
        try {
          let data = this.rawSamples[key] ? await this.rawSamples[key] : null;
          if (!data) {
            const res = await fetch(url);
            if (!res.ok) continue;
            data = await res.arrayBuffer();
          }
          this.samples[key] = await new Promise((resolve, reject) => {
            const p = ctx.decodeAudioData(data, resolve, reject);
            if (p && typeof p.then === 'function') p.then(resolve).catch(reject);
          });
        } catch (err) {
          /* тихо живём на синтезе */
        }
      }
      this.samplesLoading = false;
      this.samplesLoaded = true;
    }

    playSample(key, gain, rate) {
      const ctx = this.ctx;
      if (!ctx || this.settings.muted) return false;
      const buf = this.samples[key];
      if (!buf) return false;
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.playbackRate.value = rate || 1;
      const g = ctx.createGain();
      g.gain.value = gain != null ? gain : 0.8;
      src.connect(g);
      g.connect(this.sfxBus);
      src.start();
      return true;
    }

    tone(freq, dur, type = 'sine', gain = 0.18, slideTo = null, delay = 0, bus = null) {
      const ctx = this.ensure();
      if (!ctx || this.settings.muted) return;
      const t0 = ctx.currentTime + delay;
      const osc = ctx.createOscillator();
      osc.type = type;
      osc.frequency.setValueAtTime(Math.max(20, freq), t0);
      if (slideTo) {
        osc.frequency.exponentialRampToValueAtTime(Math.max(20, slideTo), t0 + dur);
      }
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.linearRampToValueAtTime(gain, t0 + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      osc.connect(g);
      g.connect(bus || this.sfxBus);
      osc.start(t0);
      osc.stop(t0 + dur + 0.03);
    }

    noise(dur = 0.2, gain = 0.2, freq = 1200, q = 0.7, slideTo = null, delay = 0) {
      const ctx = this.ensure();
      if (!ctx || this.settings.muted) return;
      if (!this.noiseBuf) {
        const len = Math.floor(ctx.sampleRate * 1.2);
        this.noiseBuf = ctx.createBuffer(1, len, ctx.sampleRate);
        const data = this.noiseBuf.getChannelData(0);
        for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
      }
      const t0 = ctx.currentTime + delay;
      const src = ctx.createBufferSource();
      src.buffer = this.noiseBuf;
      src.loop = true;
      const filter = ctx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.frequency.setValueAtTime(freq, t0);
      filter.Q.value = q;
      if (slideTo) filter.frequency.exponentialRampToValueAtTime(Math.max(40, slideTo), t0 + dur);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.linearRampToValueAtTime(gain, t0 + 0.008);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      src.connect(filter);
      filter.connect(g);
      g.connect(this.sfxBus);
      src.start(t0);
      src.stop(t0 + dur + 0.02);
    }

    flap() {
      if (this.playSample('flap', 0.72, 0.95 + Math.random() * 0.1)) return;
      this.noise(0.085, 0.16, 1400, 1.1, 500);
      this.tone(520, 0.09, 'triangle', 0.1, 280);
    }

    point() {
      this.tone(880, 0.09, 'triangle', 0.14);
      this.tone(1320, 0.14, 'triangle', 0.09, null, 0.06);
    }

    bonus(kind) {
      const base = kind === 2 ? 660 : 740;
      [0, 4, 7].forEach((semitone, i) => {
        const f = base * Math.pow(2, semitone / 12);
        this.tone(f, 0.13, 'triangle', 0.11, null, i * 0.055);
      });
    }

    star() {
      [880, 1108, 1320, 1760].forEach((f, i) => {
        this.tone(f, 0.22, 'sine', 0.09, null, i * 0.05);
      });
    }

    crash() {
      const played = this.playSample('defeat', 0.9);
      this.noise(0.42, played ? 0.14 : 0.32, 850, 0.6, 110);
      if (!played) this.tone(110, 0.4, 'sawtooth', 0.16, 45);
    }

    win() {
      [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => {
        this.tone(f, 0.26, 'triangle', 0.13, null, i * 0.11);
      });
    }

    lose() {
      [392, 329.6, 261.6].forEach((f, i) => {
        this.tone(f, 0.3, 'triangle', 0.12, null, i * 0.13);
      });
    }

    // Фоновая музыка — файл sounds/music.wav (спокойный эмбиент-луп).
    startMusic() {
      const bgm = this.bgm || (this.bgm = document.getElementById('bgm'));
      if (!bgm) return;
      bgm.loop = true;
      bgm.volume = this.settings.muted ? 0 : 0.3;
      this.musicOn = true;
      const p = bgm.play();
      if (p && typeof p.catch === 'function') {
        p.catch(() => {
          this.musicOn = false;
        });
      }
    }

    stopMusic() {
      this.musicOn = false;
      if (this.bgm) this.bgm.pause();
    }
  }

  /* ========================= лидерборд ============================ */

  class Leaderboard {
    constructor() {
      this.data = loadJSON(LB_KEY, null) || {
        solo: [],
        duels: [],
        history: [],
        streaks: [],
        session: { soloRuns: 0, duels: 0, wins: 0, best: 0, streak: 0, bestStreak: 0 }
      };
      if (!Array.isArray(this.data.solo)) this.data.solo = [];
      if (!Array.isArray(this.data.duels)) this.data.duels = [];
      if (!Array.isArray(this.data.history)) this.data.history = [];
      if (!Array.isArray(this.data.streaks)) this.data.streaks = [];
      if (!this.data.daily || typeof this.data.daily !== 'object' || Array.isArray(this.data.daily)) {
        this.data.daily = {};
      }
      if (!this.data.session) this.data.session = {
        soloRuns: 0, duels: 0, wins: 0, best: 0, streak: 0, bestStreak: 0
      };
      if (typeof this.data.feathers !== 'number') this.data.feathers = 0;
      if (typeof this.data.bestDistance !== 'number') this.data.bestDistance = 0;
      if (!this.data.dailyDistance || typeof this.data.dailyDistance !== 'object') {
        this.data.dailyDistance = {};
      }
      if (!this.data.dailyStreak || typeof this.data.dailyStreak !== 'object') {
        this.data.dailyStreak = { last: '', count: 0 };
      }
      if (!this.data.missions || typeof this.data.missions !== 'object' || !Array.isArray(this.data.missions.list)) {
        this.data.missions = { date: '', list: [], bonus: false };
      }
      if (!this.data.cosmetics || typeof this.data.cosmetics !== 'object') {
        this.data.cosmetics = { trails: ['species'], frames: ['none'] };
      }
      if (!Array.isArray(this.data.cosmetics.trails)) this.data.cosmetics.trails = ['species'];
      if (!Array.isArray(this.data.cosmetics.frames)) this.data.cosmetics.frames = ['none'];
      if (!this.data.week || typeof this.data.week !== 'object') {
        this.data.week = { key: '', best: 0 };
      }
      this.newId = null;
      this.tab = 'solo';
    }

    save() {
      saveJSON(LB_KEY, this.data);
    }

    uid() {
      return now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
    }

    get soloBest() {
      return this.data.solo.reduce((m, e) => Math.max(m, e.score), 0);
    }

    addSolo(score, species) {
      const entry = { id: this.uid(), score, at: now(), species };
      this.data.solo.push(entry);
      this.data.solo.sort((a, b) => b.score - a.score || b.at - a.at);
      this.data.solo = this.data.solo.slice(0, 30);
      const s = this.data.session;
      s.soloRuns++;
      s.best = Math.max(s.best, score);
      this.newId = entry.id;
      this.save();
      return entry;
    }

    addDuel(info) {
      const entry = {
        id: this.uid(),
        at: now(),
        win: !!info.win,
        draw: !!info.draw,
        myScore: info.myScore | 0,
        oppScore: info.oppScore | 0,
        mode: info.mode || 'last'
      };
      this.data.duels.push(entry);
      this.data.duels.sort((a, b) => b.myScore - a.myScore || b.at - a.at);
      this.data.duels = this.data.duels.slice(0, 40);

      this.data.history.unshift(entry);
      this.data.history = this.data.history.slice(0, 10);

      const s = this.data.session;
      s.duels++;
      if (entry.win) {
        s.wins++;
        s.streak++;
        s.bestStreak = Math.max(s.bestStreak, s.streak);
        // Отдельный топ серий побед — «зал славы по победам».
        this.data.streaks.push({ id: entry.id, len: s.streak, at: entry.at, mode: entry.mode });
        this.data.streaks.sort((a, b) => b.len - a.len || b.at - a.at);
        this.data.streaks = this.data.streaks.slice(0, 30);
      } else if (!entry.draw) {
        s.streak = 0;
      }
      this.newId = entry.id;
      this.save();
      return entry;
    }

    clear() {
      this.data = {
        solo: [],
        duels: [],
        history: [],
        streaks: [],
        daily: {},
        dailyDistance: {},
        dailyStreak: { last: '', count: 0 },
        missions: { date: '', list: [], bonus: false },
        cosmetics: { trails: ['species'], frames: ['none'] },
        feathers: 0,
        bestDistance: 0,
        week: { key: '', best: 0 },
        session: { soloRuns: 0, duels: 0, wins: 0, best: 0, streak: 0, bestStreak: 0 }
      };
      this.newId = null;
      this.save();
    }

    topSolo(n = 10) {
      return this.data.solo.slice(0, n);
    }

    topDuels(n = 10) {
      return this.data.duels.slice(0, n);
    }

    history(n = 10) {
      return this.data.history.slice(0, n);
    }

    topStreaks(n = 10) {
      return this.data.streaks.slice(0, n);
    }

    addDaily(date, score) {
      const cur = this.data.daily[date] || 0;
      if (score > cur) this.data.daily[date] = score;
      const keys = Object.keys(this.data.daily).sort();
      while (keys.length > 14) delete this.data.daily[keys.shift()];
      this.save();
    }

    dailyBest(date) {
      return this.data.daily[date] || 0;
    }

    dailyInfo() {
      const t = todayUTC();
      return { t, s: this.dailyBest(t) };
    }

    addFeathers(n) {
      const add = Math.max(0, Math.round(n || 0));
      if (!add) return;
      this.data.feathers += add;
      this.save();
    }

    touchDaily(date) {
      const d = date || todayUTC();
      const st = this.data.dailyStreak;
      if (st.last === d) return st.count;
      const diff = st.last ? dayDiff(st.last, d) : 999;
      st.count = diff === 1 ? (st.count || 0) + 1 : 1;
      st.last = d;
      this.save();
      return st.count;
    }

    effectiveStreak() {
      const st = this.data.dailyStreak;
      if (!st || !st.last) return 0;
      const today = todayUTC();
      const diff = dayDiff(st.last, today);
      return diff === 0 || diff === 1 ? st.count || 0 : 0;
    }

    dailyMissions(date) {
      const d = date || todayUTC();
      if (this.data.missions.date !== d || !this.data.missions.list.length) {
        const rnd = mulberry32(hashString('missions|' + d));
        const pool = MISSION_POOL.slice();
        for (let i = pool.length - 1; i > 0; i--) {
          const j = Math.floor(rnd() * (i + 1));
          const tmp = pool[i];
          pool[i] = pool[j];
          pool[j] = tmp;
        }
        const list = pool.slice(0, 3).map((m, i) => {
          const lvl = i === 0 ? (rnd() < 0.55 ? 0 : 1) : (rnd() < 0.6 ? 1 : 2);
          const target = m.targets[Math.min(lvl, m.targets.length - 1)];
          return { id: m.id, target, progress: 0, done: false };
        });
        this.data.missions = { date: d, list, bonus: false };
        this.save();
      }
      return this.data.missions;
    }

    addMissionProgress(stats, date) {
      const md = this.dailyMissions(date);
      const completed = [];
      let changed = false;
      for (const item of md.list) {
        if (item.done) continue;
        const def = MISSION_POOL.find(m => m.id === item.id);
        if (!def) continue;
        const add = Math.max(0, Math.round(stats[def.metric] || 0));
        if (!add) continue;
        item.progress = Math.min(item.target, item.progress + add);
        changed = true;
        if (item.progress >= item.target) {
          item.done = true;
          this.data.feathers += MISSION_REWARD;
          completed.push(item);
        }
      }
      let bonus = false;
      if (md.list.length && md.list.every(x => x.done) && !md.bonus) {
        md.bonus = true;
        this.data.feathers += 10;
        bonus = true;
        changed = true;
      }
      if (changed) this.save();
      return { md, completed, bonus };
    }

    ownsCosmetic(kind, id) {
      const owned = kind === 'trail' ? this.data.cosmetics.trails : this.data.cosmetics.frames;
      return owned.includes(id);
    }

    buyCosmetic(kind, id) {
      const list = kind === 'trail' ? TRAILS : FRAMES;
      const item = list.find(x => x.id === id);
      if (!item) return false;
      if (this.ownsCosmetic(kind, id)) return true;
      if (this.data.feathers < item.price) return false;
      this.data.feathers -= item.price;
      if (kind === 'trail') this.data.cosmetics.trails.push(id);
      else this.data.cosmetics.frames.push(id);
      this.save();
      return true;
    }

    bumpWeek(score) {
      const key = weekKey(Date.now());
      if (this.data.week.key !== key) this.data.week = { key, best: 0 };
      if (score > this.data.week.best) {
        this.data.week.best = score;
        this.save();
      }
    }
  }

  /* ======================= палитры и птицы ======================== */

  const PAL = {
    skyTop: [hexToRgb('#79d9ef'), hexToRgb('#061528')],
    skyBot: [hexToRgb('#d9f7f0'), hexToRgb('#143552')],
    sun: [hexToRgb('#fff3c4'), hexToRgb('#e8f1ff')],
    mountainFar: [hexToRgb('#8fcfc8'), hexToRgb('#132c42')],
    mountainNear: [hexToRgb('#57a8a5'), hexToRgb('#0d2133')],
    jungle: [hexToRgb('#2b7f5c'), hexToRgb('#08211f')],
    jungleDark: [hexToRgb('#1c5f45'), hexToRgb('#06191a')],
    leaf: [hexToRgb('#2f8f5d'), hexToRgb('#0a2b26')],
    leafFront: [hexToRgb('#1d5c3e'), hexToRgb('#041413')],
    ground: [hexToRgb('#dcc98d'), hexToRgb('#2f3a33')],
    groundDark: [hexToRgb('#c2ab6b'), hexToRgb('#232c27')],
    bamboo: [hexToRgb('#93c94f'), hexToRgb('#33502c')],
    bambooLight: [hexToRgb('#c7e987'), hexToRgb('#4c6b3b')],
    bambooDark: [hexToRgb('#5f9a35'), hexToRgb('#1e3520')],
    nightTint: [hexToRgb('#ffd9a0'), hexToRgb('#0a1830')]
  };

  // Биомы: каждая запись — полный набор день/ночь. Палитры плавно
  // перетекают друг в друга по мере прохождения труб, поэтому фон
  // не выглядит одной и той же картинкой весь забег.
  const BIOMES = [
    {
      name: 'Джунгли',
      pal: PAL
    },
    {
      name: 'Закат',
      pal: {
        skyTop: [hexToRgb('#ff9a62'), hexToRgb('#0b1233')],
        skyBot: [hexToRgb('#ffe7b3'), hexToRgb('#3a2350')],
        sun: [hexToRgb('#fff1c0'), hexToRgb('#ffe2b0')],
        mountainFar: [hexToRgb('#d08a86'), hexToRgb('#241a44')],
        mountainNear: [hexToRgb('#9c5f6f'), hexToRgb('#161030')],
        jungle: [hexToRgb('#6f6a3e'), hexToRgb('#141024')],
        jungleDark: [hexToRgb('#4c4a29'), hexToRgb('#0b0918')],
        leaf: [hexToRgb('#84793f'), hexToRgb('#1a1730')],
        leafFront: [hexToRgb('#453c22'), hexToRgb('#07050f')],
        ground: [hexToRgb('#f0c583'), hexToRgb('#3b2b2a')],
        groundDark: [hexToRgb('#cf9c5c'), hexToRgb('#291d1e')],
        bamboo: [hexToRgb('#c2b34f'), hexToRgb('#3f3423')],
        bambooLight: [hexToRgb('#efe092'), hexToRgb('#63502f')],
        bambooDark: [hexToRgb('#87802f'), hexToRgb('#241c12')],
        nightTint: [hexToRgb('#ffd9a0'), hexToRgb('#0a1830')]
      }
    },
    {
      name: 'Гроза',
      pal: {
        skyTop: [hexToRgb('#6f8ba3'), hexToRgb('#050b18')],
        skyBot: [hexToRgb('#c3d5de'), hexToRgb('#16263a')],
        sun: [hexToRgb('#eef4ff'), hexToRgb('#dfe9ff')],
        mountainFar: [hexToRgb('#8aa0ad'), hexToRgb('#101d2c')],
        mountainNear: [hexToRgb('#5f7686'), hexToRgb('#0a1420')],
        jungle: [hexToRgb('#3f6150'), hexToRgb('#08161a')],
        jungleDark: [hexToRgb('#2b463c'), hexToRgb('#051015')],
        leaf: [hexToRgb('#3f6f5a'), hexToRgb('#0a1c1f')],
        leafFront: [hexToRgb('#233f36'), hexToRgb('#040d10')],
        ground: [hexToRgb('#c9cba8'), hexToRgb('#2b332f')],
        groundDark: [hexToRgb('#a9ae8b'), hexToRgb('#1e2523')],
        bamboo: [hexToRgb('#93b25c'), hexToRgb('#2f4630')],
        bambooLight: [hexToRgb('#cbe08e'), hexToRgb('#48603f')],
        bambooDark: [hexToRgb('#5f7d3a'), hexToRgb('#1b2a1c')],
        nightTint: [hexToRgb('#cfe0ff'), hexToRgb('#081426')]
      }
    },
    {
      name: 'Сакура',
      pal: {
        skyTop: [hexToRgb('#ffc6d9'), hexToRgb('#0c1030')],
        skyBot: [hexToRgb('#fff2f6'), hexToRgb('#33204a')],
        sun: [hexToRgb('#fff6e6'), hexToRgb('#ffe7f2')],
        mountainFar: [hexToRgb('#d9a6bd'), hexToRgb('#231a42')],
        mountainNear: [hexToRgb('#b97e9d'), hexToRgb('#150f2e')],
        jungle: [hexToRgb('#5f7d62'), hexToRgb('#121426')],
        jungleDark: [hexToRgb('#44604a'), hexToRgb('#0a0b1a')],
        leaf: [hexToRgb('#6c9a6e'), hexToRgb('#182038')],
        leafFront: [hexToRgb('#3a5a44'), hexToRgb('#05080f')],
        ground: [hexToRgb('#eadcc6'), hexToRgb('#352b35')],
        groundDark: [hexToRgb('#cbb79e'), hexToRgb('#241d26')],
        bamboo: [hexToRgb('#a8c76a'), hexToRgb('#37452f')],
        bambooLight: [hexToRgb('#dceba4'), hexToRgb('#53653f')],
        bambooDark: [hexToRgb('#72953f'), hexToRgb('#212c1a')],
        nightTint: [hexToRgb('#ffd7e4'), hexToRgb('#0c1030')]
      }
    },
    {
      name: 'Ледник',
      pal: {
        skyTop: [hexToRgb('#8fd8ea'), hexToRgb('#07152e')],
        skyBot: [hexToRgb('#eafcff'), hexToRgb('#163a55')],
        sun: [hexToRgb('#ffffff'), hexToRgb('#e6f6ff')],
        mountainFar: [hexToRgb('#9fc6d6'), hexToRgb('#102a3e')],
        mountainNear: [hexToRgb('#6f9fb6'), hexToRgb('#0a1d2e')],
        jungle: [hexToRgb('#3f7f7a'), hexToRgb('#082024')],
        jungleDark: [hexToRgb('#2a5f5c'), hexToRgb('#051417')],
        leaf: [hexToRgb('#4f9a8d'), hexToRgb('#0a2a2c')],
        leafFront: [hexToRgb('#2c6a63'), hexToRgb('#041213')],
        ground: [hexToRgb('#e6f0ec'), hexToRgb('#2c3a3c')],
        groundDark: [hexToRgb('#c6d8d3'), hexToRgb('#1e2a2c')],
        bamboo: [hexToRgb('#9bd0b4'), hexToRgb('#2f5047')],
        bambooLight: [hexToRgb('#d4f0dd'), hexToRgb('#4c7062')],
        bambooDark: [hexToRgb('#5f9a80'), hexToRgb('#1b352d')],
        nightTint: [hexToRgb('#dff4ff'), hexToRgb('#07152e')]
      }
    }
  ];

  let activePal = PAL;

  function resolvePalette(a, b, k) {
    const out = {};
    for (const key in PAL) {
      const av = (a && a[key]) || PAL[key];
      const bv = (b && b[key]) || PAL[key];
      out[key] = [
        mixRgb(av[0], bv[0], k),
        mixRgb(av[1], bv[1], k)
      ];
    }
    return out;
  }

  const col = (key, t, a = 1) => {
    const pair = (activePal && activePal[key]) || PAL[key] || PAL.skyBot;
    return rgb(mixRgb(pair[0], pair[1], clamp(t, 0, 1)), a);
  };

  const SPECIES = {
    ara: {
      body: '#e0413c', bodyLight: '#ff7f66', bodyDark: '#a41f2f', belly: '#ff9f74',
      wing: '#2a5faa', wingLight: '#6aa0ec', wingDark: '#163a75',
      wingAccent: '#ffd166', wingAccentDark: '#dfa62c',
      tail: '#2a6fdb', tailLight: '#7fb2ff', tailDark: '#16408f',
      beak: '#ece2cc', beakLight: '#fffaf0', beakDark: '#bfae8e', beakLower: '#b9ab90',
      cere: '#3b4048', cheek: '#fbf4e4', cheekEdge: '#ddcfb8',
      eyeRing: '#f7ecda', iris: '#e8b64d', outline: '#521722'
    },
    cockatoo: {
      body: '#f4efe3', bodyLight: '#fffdf8', bodyDark: '#cdbfa5', belly: '#fff8ea',
      wing: '#e2d6c0', wingLight: '#fbf5e8', wingDark: '#b9aa8e',
      wingAccent: '#ffd166', wingAccentDark: '#dfa62c',
      tail: '#e9dfcc', tailLight: '#fff9ee', tailDark: '#b7a88e',
      beak: '#4a4a4a', beakLight: '#747474', beakDark: '#282828', beakLower: '#333333',
      cere: '#2c2c2c', cheek: '#ffe2de', cheekEdge: '#e9bab3',
      eyeRing: '#f0e7d5', iris: '#a9742f', crest: '#ffd166', crestDark: '#e2a331',
      outline: '#6b5a45'
    },
    grey: {
      body: '#8d99a6', bodyLight: '#cbd4dc', bodyDark: '#535d68', belly: '#b4bec8',
      wing: '#68727d', wingLight: '#9fa9b4', wingDark: '#414a54',
      wingAccent: '#c0392b', wingAccentDark: '#8c2418',
      tail: '#c0392b', tailLight: '#e57a67', tailDark: '#8c2418',
      beak: '#34393e', beakLight: '#5b6268', beakDark: '#1a1e22', beakLower: '#24282c',
      cere: '#23272b', cheek: '#eef2f5', cheekEdge: '#c7d0d8',
      eyeRing: '#e9edf1', iris: '#d6ab54', outline: '#39434c'
    },
    ringneck: {
      body: '#43b04e', bodyLight: '#93e37c', bodyDark: '#1f6b30', belly: '#a9e98c',
      wing: '#2b8f46', wingLight: '#63c96f', wingDark: '#17572b',
      wingAccent: '#d5eda2', wingAccentDark: '#a5c476',
      tail: '#1f7a45', tailLight: '#59bd77', tailDark: '#10492a',
      beak: '#df5563', beakLight: '#f7949c', beakDark: '#a12b3d', beakLower: '#8f2334',
      cere: '#6f2029', cheek: '#b9e99c', cheekEdge: '#89c271',
      eyeRing: '#f2e8d0', iris: '#e2b84f', ring: '#232935', ringAccent: '#e8d5a0',
      outline: '#17452a'
    }
  };

  function featherShape(ctx, x, y, angle, len, width) {
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    const nx = -s;
    const ny = c;
    const tx = x + c * len;
    const ty = y + s * len;
    const mx = x + c * len * 0.55;
    const my = y + s * len * 0.55;
    ctx.beginPath();
    ctx.moveTo(x + nx * width * 0.4, y + ny * width * 0.4);
    ctx.quadraticCurveTo(mx + nx * width, my + ny * width, tx, ty);
    ctx.quadraticCurveTo(mx - nx * width * 0.25, my - ny * width * 0.25, x - nx * width * 0.4, y - ny * width * 0.4);
    ctx.closePath();
  }

  const SPECIES_NAMES = { ara: 'Ара', cockatoo: 'Какаду', grey: 'Жако', ringneck: 'Ожереловый' };

  // Скины открываются по личному рекорду: это видимая цель забега,
  // а не просто переключатель цвета в настройках.
  const SKIN_UNLOCK = { ara: 0, cockatoo: 3, grey: 20, ringneck: 35 };
  const SPECIES_ORDER = ['ara', 'cockatoo', 'grey', 'ringneck'];

  function skinUnlocked(species, best) {
    return (best || 0) >= (SKIN_UNLOCK[species] || 0);
  }

  function plural(n, forms) {
    const a = Math.abs(n) % 100;
    const b = a % 10;
    if (a > 10 && a < 20) return forms[2];
    if (b > 1 && b < 5) return forms[1];
    if (b === 1) return forms[0];
    return forms[2];
  }

  function nextSkin(score) {
    let best = null;
    for (const sp of SPECIES_ORDER) {
      const need = SKIN_UNLOCK[sp] || 0;
      if (need > (score || 0) && (!best || need < best.need)) {
        best = { species: sp, name: SPECIES_NAMES[sp], need, prev: 0 };
      }
    }
    if (!best) return null;
    let prev = 0;
    for (const sp of SPECIES_ORDER) {
      const need = SKIN_UNLOCK[sp] || 0;
      if (need < best.need && need > prev) prev = need;
    }
    best.prev = prev;
    return best;
  }

  const MISSION_POOL = [
    { id: 'pipes', metric: 'pipes', targets: [18, 26, 40], text: n => `Пройди ${n} ${plural(n, ['трубу', 'трубы', 'труб'])}` },
    { id: 'score', metric: 'score', targets: [20, 35, 55], text: n => `Набери ${n} ${plural(n, ['очко', 'очка', 'очков'])} за день` },
    { id: 'fruits', metric: 'fruits', targets: [4, 6, 9], text: n => `Собери ${n} ${plural(n, ['фрукт', 'фрукта', 'фруктов'])}` },
    { id: 'rings', metric: 'rings', targets: [1, 2, 3], text: n => `Пройди ${n} ${plural(n, ['кольцо', 'кольца', 'колец'])}` },
    { id: 'near', metric: 'near', targets: [3, 5, 8], text: n => `Сделай ${n} ${plural(n, ['пролёт', 'пролёта', 'пролётов'])} впритирку` },
    { id: 'distance', metric: 'distance', targets: [120, 220, 350], text: n => `Пролети ${n} ${plural(n, ['метр', 'метра', 'метров'])}` }
  ];

  const MISSION_REWARD = 5;

  function missionLabel(item) {
    const def = MISSION_POOL.find(m => m.id === item.id);
    if (!def) return item.id;
    const target = item.target != null ? item.target : def.targets[0];
    return def.text(target);
  }

  const TRAILS = [
    { id: 'species', name: 'Окрас', price: 0 },
    { id: 'spark', name: 'Искры', price: 15, color: '#ffd166', kind: 'spark' },
    { id: 'ember', name: 'Угольки', price: 30, color: '#ff7a5c', kind: 'spark' },
    { id: 'rainbow', name: 'Радуга', price: 60, kind: 'rainbow' }
  ];

  const FRAMES = [
    { id: 'none', name: 'Без рамки', price: 0 },
    { id: 'gold', name: 'Золото', price: 25, color: '#ffd166' },
    { id: 'aqua', name: 'Бирюза', price: 45, color: '#2fd4c4' },
    { id: 'ember', name: 'Закат', price: 70, color: '#ff7a5c' }
  ];

  const MEDALS = [
    { id: 'gold', min: 50, name: 'Золото' },
    { id: 'silver', min: 25, name: 'Серебро' },
    { id: 'bronze', min: 10, name: 'Бронза' }
  ];

  function medalFor(score) {
    for (const m of MEDALS) if ((score || 0) >= m.min) return m;
    return null;
  }

  function weekKey(ts) {
    const d = new Date(ts || Date.now());
    const t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    const day = (new Date(t).getUTCDay() + 6) % 7;
    const thursday = t + (3 - day) * 86400000;
    const yearStart = Date.UTC(new Date(thursday).getUTCFullYear(), 0, 1);
    const week = Math.floor((thursday - yearStart) / 604800000) + 1;
    return String(new Date(thursday).getUTCFullYear()) + '-W' + String(week).padStart(2, '0');
  }

  function weekStartMs() {
    const d = new Date();
    const t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    const day = (new Date(t).getUTCDay() + 6) % 7;
    return t - day * 86400000;
  }

  function dayDiff(a, b) {
    const da = new Date(a + 'T00:00:00Z').getTime();
    const db = new Date(b + 'T00:00:00Z').getTime();
    return Math.round((db - da) / 86400000);
  }

  function drawParrot(ctx, x, y, rot, species, wingPhase, opts) {
    const S = SPECIES[species] || SPECIES.ara;
    const o = opts || {};
    const scale = o.scale || 1;
    const amp = o.wingAmp != null ? o.wingAmp : 0.5;
    const squash = clamp(o.squash || 0, 0, 1);
    const lag = clamp(o.lag || 0, -1.2, 1.2);
    const baseAlpha = o.alpha != null ? o.alpha : 1;

    ctx.save();
    ctx.globalAlpha = baseAlpha;
    ctx.translate(x, y);
    ctx.rotate(rot);
    ctx.scale(scale, scale);
    if (squash > 0.01) ctx.scale(1 + squash * 0.075, 1 - squash * 0.065);

    const tailSwing = Math.sin(wingPhase) * 0.05 + lag * 0.16;

    // ---- хвост: три пера веером, тёмная подложка даёт контур ----
    ctx.save();
    ctx.translate(-8, 3);
    ctx.rotate(tailSwing);
    ctx.fillStyle = S.tailDark;
    for (let i = 0; i < 3; i++) {
      const a = 2.32 + i * 0.17;
      featherShape(ctx, 0, 0, a, 25 + i * 3, 3.6);
      ctx.fill();
    }
    const tailGrad = ctx.createLinearGradient(0, 0, -24, 14);
    tailGrad.addColorStop(0, S.tail);
    tailGrad.addColorStop(0.62, S.tail);
    tailGrad.addColorStop(1, S.tailDark);
    ctx.fillStyle = tailGrad;
    for (let i = 0; i < 3; i++) {
      const a = 2.34 + i * 0.165;
      featherShape(ctx, 0, 0, a, 23 + i * 3, 2.7);
      ctx.fill();
    }
    ctx.globalAlpha = baseAlpha * 0.32;
    ctx.fillStyle = S.tailLight;
    for (let i = 0; i < 3; i++) {
      const a = 2.34 + i * 0.165;
      const len = 23 + i * 3;
      const tx = Math.cos(a) * len;
      const ty = Math.sin(a) * len;
      ctx.beginPath();
      ctx.ellipse(tx, ty, 2.1, 1.0, a, 0, TAU);
      ctx.fill();
    }
    ctx.globalAlpha = baseAlpha;
    ctx.restore();

    // ---- тёмный силуэт-подложка: мягкий контур без «чёрной обводки» ----
    ctx.fillStyle = S.outline;
    ctx.beginPath();
    ctx.ellipse(0, 0.4, 17.7, 13.7, -0.05, 0, TAU);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(12, -8, 10.2, 0, TAU);
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(19.2, -11.6);
    ctx.quadraticCurveTo(27.2, -12.8, 28.8, -7.6);
    ctx.quadraticCurveTo(29.5, -3.2, 26.4, -3.4);
    ctx.quadraticCurveTo(23.2, -3.8, 18.8, -5.0);
    ctx.closePath();
    ctx.fill();

    // ---- тело ----
    const bodyGrad = ctx.createLinearGradient(-13, -14, 13, 14);
    bodyGrad.addColorStop(0, S.bodyLight);
    bodyGrad.addColorStop(0.45, S.body);
    bodyGrad.addColorStop(1, S.bodyDark);
    ctx.fillStyle = bodyGrad;
    ctx.beginPath();
    ctx.ellipse(0, 0, 17, 13, -0.05, 0, TAU);
    ctx.fill();

    // объём: живот, тень спины и пёрышки на груди
    ctx.save();
    ctx.beginPath();
    ctx.ellipse(0, 0, 17, 13, -0.05, 0, TAU);
    ctx.clip();
    const bellyGrad = ctx.createRadialGradient(-5, 5, 1, -5, 5, 13);
    bellyGrad.addColorStop(0, S.belly);
    bellyGrad.addColorStop(0.62, S.bodyLight);
    bellyGrad.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.globalAlpha = baseAlpha * 0.55;
    ctx.fillStyle = bellyGrad;
    ctx.fillRect(-18, -14, 36, 28);
    const backGrad = ctx.createLinearGradient(4, -12, 16, 10);
    backGrad.addColorStop(0, 'rgba(0,0,0,0)');
    backGrad.addColorStop(1, 'rgba(0,0,0,0.22)');
    ctx.fillStyle = backGrad;
    ctx.fillRect(-18, -14, 36, 28);
    ctx.globalAlpha = baseAlpha * 0.18;
    ctx.strokeStyle = S.bodyDark;
    ctx.lineWidth = 0.7;
    for (let i = 0; i < 3; i++) {
      const fx = -9 + i * 4.5;
      const fy = 6.4 + (i % 2) * 1.4;
      ctx.beginPath();
      ctx.arc(fx, fy, 3.2, 0.15, Math.PI - 0.15);
      ctx.stroke();
    }
    ctx.globalAlpha = baseAlpha;
    ctx.restore();

    // ---- голова ----
    const headGrad = ctx.createRadialGradient(8.5, -12.5, 1, 12, -8, 12.5);
    headGrad.addColorStop(0, S.bodyLight);
    headGrad.addColorStop(0.6, S.body);
    headGrad.addColorStop(1, S.bodyDark);
    ctx.fillStyle = headGrad;
    ctx.beginPath();
    ctx.arc(12, -8, 9.6, 0, TAU);
    ctx.fill();

    // ---- щека ----
    if (S.cheek) {
      ctx.save();
      ctx.globalAlpha = baseAlpha * 0.94;
      ctx.fillStyle = S.cheek;
      ctx.beginPath();
      ctx.ellipse(15.2, -10.1, 5.1, 4.3, -0.2, 0, TAU);
      ctx.fill();
      ctx.globalAlpha = baseAlpha * 0.45;
      ctx.strokeStyle = S.cheekEdge || S.cheek;
      ctx.lineWidth = 0.7;
      ctx.stroke();
      // характерные штрихи оперения на «лице» ара и жако
      if (species === 'ara' || species === 'grey') {
        ctx.globalAlpha = baseAlpha * 0.22;
        ctx.strokeStyle = S.outline;
        ctx.lineWidth = 0.55;
        for (let i = 0; i < 3; i++) {
          ctx.beginPath();
          ctx.moveTo(12.6 + i * 0.4, -12.4 + i * 2.1);
          ctx.quadraticCurveTo(16.4 + i * 0.3, -11.8 + i * 2.0, 19.2, -10.6 + i * 1.9);
          ctx.stroke();
        }
      }
      ctx.restore();
    }

    // ---- ожерелье кольчатого попугая ----
    if (S.ring) {
      ctx.save();
      ctx.strokeStyle = S.ring;
      ctx.lineWidth = 2.3;
      ctx.beginPath();
      ctx.arc(10.2, -5.4, 8.4, 0.12, 1.95);
      ctx.stroke();
      ctx.strokeStyle = S.ringAccent;
      ctx.lineWidth = 1.1;
      ctx.beginPath();
      ctx.arc(10.2, -5.4, 8.4, 0.16, 1.45);
      ctx.stroke();
      ctx.restore();
    }

    // ---- хохолок какаду ----
    if (S.crest) {
      for (let i = 0; i < 5; i++) {
        const a = -2.06 + i * 0.3;
        const len = 11.5 + i * 1.6;
        ctx.save();
        ctx.translate(9.2, -16.2);
        ctx.rotate(a + Math.sin(wingPhase) * 0.05 + lag * 0.2);
        const crestGrad = ctx.createLinearGradient(0, 0, len, 0);
        crestGrad.addColorStop(0, S.crestDark || S.crest);
        crestGrad.addColorStop(1, S.crest);
        ctx.fillStyle = crestGrad;
        featherShape(ctx, 0, 0, 0, len, 2.9);
        ctx.fill();
        ctx.globalAlpha = baseAlpha * 0.25;
        ctx.strokeStyle = S.outline;
        ctx.lineWidth = 0.6;
        ctx.stroke();
        ctx.globalAlpha = baseAlpha;
        ctx.restore();
      }
    }

    // ---- крыло: кроющие перья, маховые и акцентная полоса ----
    const wingAngle = Math.sin(wingPhase) * amp - 0.12;
    ctx.save();
    ctx.translate(-2, 1);
    ctx.rotate(wingAngle);

    ctx.globalAlpha = baseAlpha * 0.9;
    ctx.fillStyle = S.outline;
    ctx.beginPath();
    ctx.ellipse(-3, 5.2, 14.2, 7.6, -0.16, 0, TAU);
    ctx.fill();
    ctx.globalAlpha = baseAlpha;

    const wingGrad = ctx.createLinearGradient(-14, -3, 4, 10);
    wingGrad.addColorStop(0, S.wingLight);
    wingGrad.addColorStop(0.55, S.wing);
    wingGrad.addColorStop(1, S.wingDark);
    ctx.fillStyle = wingGrad;
    ctx.beginPath();
    ctx.moveTo(7, 0.6);
    ctx.quadraticCurveTo(0, -4.6, -13, 1.2);
    ctx.quadraticCurveTo(-16.4, 5.6, -9, 9.2);
    ctx.quadraticCurveTo(-1, 8.9, 7, 4.2);
    ctx.closePath();
    ctx.fill();

    for (let i = 0; i < 3; i++) {
      const flutter = Math.sin(wingPhase + i * 0.7) * 0.03;
      const a = 2.62 + i * 0.12 + flutter;
      const len = 12 + i * 2.2;
      ctx.fillStyle = i % 2 ? S.wingDark : S.wing;
      featherShape(ctx, -8, 7.6, a, len, 2.9);
      ctx.fill();
      ctx.globalAlpha = baseAlpha * 0.45;
      ctx.strokeStyle = S.wingLight;
      ctx.lineWidth = 0.7;
      ctx.stroke();
      ctx.globalAlpha = baseAlpha;
    }

    ctx.strokeStyle = S.wingAccent;
    ctx.lineWidth = 3.1;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(-11.5, 1.8);
    ctx.quadraticCurveTo(-4, 2.2, 1.5, 4.2);
    ctx.stroke();
    ctx.strokeStyle = S.wingAccentDark || S.wingAccent;
    ctx.lineWidth = 0.9;
    ctx.beginPath();
    ctx.moveTo(-11.5, 3.3);
    ctx.quadraticCurveTo(-4, 3.7, 1.8, 5.6);
    ctx.stroke();

    ctx.globalAlpha = baseAlpha * 0.35;
    ctx.strokeStyle = S.wingDark;
    ctx.lineWidth = 0.8;
    for (let i = 0; i < 2; i++) {
      ctx.beginPath();
      ctx.moveTo(-12 + i * 3, 4.5 + i * 1.2);
      ctx.quadraticCurveTo(-7 + i * 3, 6.8 + i * 1.2, -3 + i * 3, 7.4 + i * 1.2);
      ctx.stroke();
    }
    ctx.globalAlpha = baseAlpha * 0.4;
    ctx.fillStyle = S.wingLight;
    ctx.beginPath();
    ctx.ellipse(-4, 1.4, 6.2, 2.2, -0.25, 0, TAU);
    ctx.fill();
    ctx.globalAlpha = baseAlpha;
    ctx.restore();

    // ---- клюв ----
    const beakGrad = ctx.createLinearGradient(20, -12.5, 27, 1);
    beakGrad.addColorStop(0, S.beakLight);
    beakGrad.addColorStop(0.5, S.beak);
    beakGrad.addColorStop(1, S.beakDark);
    ctx.fillStyle = beakGrad;
    ctx.beginPath();
    ctx.moveTo(19.5, -11.1);
    ctx.quadraticCurveTo(26.6, -12.4, 28.1, -7.6);
    ctx.quadraticCurveTo(28.9, -3.7, 26.6, -3.9);
    ctx.quadraticCurveTo(23.2, -4.1, 19.6, -5.0);
    ctx.quadraticCurveTo(18.7, -8.1, 19.5, -11.1);
    ctx.closePath();
    ctx.fill();
    ctx.globalAlpha = baseAlpha * 0.55;
    ctx.strokeStyle = S.outline;
    ctx.lineWidth = 0.9;
    ctx.stroke();
    ctx.globalAlpha = baseAlpha;

    // восковица и ноздря
    ctx.globalAlpha = baseAlpha * 0.92;
    ctx.fillStyle = S.cere;
    ctx.beginPath();
    ctx.ellipse(20.2, -9.7, 1.7, 1.2, -0.35, 0, TAU);
    ctx.fill();
    ctx.fillStyle = 'rgba(0,0,0,0.55)';
    ctx.beginPath();
    ctx.arc(20.3, -9.8, 0.35, 0, TAU);
    ctx.fill();
    ctx.globalAlpha = baseAlpha;

    // нижний клюв
    ctx.fillStyle = S.beakLower || S.beak;
    ctx.beginPath();
    ctx.moveTo(19.7, -4.3);
    ctx.quadraticCurveTo(23.4, -3.4, 23.1, 0.1);
    ctx.quadraticCurveTo(22.1, 1.5, 20.7, 0.8);
    ctx.quadraticCurveTo(19.2, -0.4, 19.3, -2.7);
    ctx.closePath();
    ctx.fill();
    ctx.globalAlpha = baseAlpha * 0.55;
    ctx.strokeStyle = S.outline;
    ctx.lineWidth = 0.7;
    ctx.stroke();
    // линия смыкания клюва
    ctx.strokeStyle = S.outline;
    ctx.globalAlpha = baseAlpha * 0.45;
    ctx.lineWidth = 0.6;
    ctx.beginPath();
    ctx.moveTo(19.9, -4.3);
    ctx.quadraticCurveTo(23.2, -4.2, 26.8, -4.0);
    ctx.stroke();
    ctx.globalAlpha = baseAlpha;

    // блик на клюве
    ctx.globalAlpha = baseAlpha * 0.6;
    ctx.strokeStyle = '#fffdf5';
    ctx.lineWidth = 1.0;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(21.2, -9.9);
    ctx.quadraticCurveTo(24.6, -10.5, 26.6, -8.1);
    ctx.stroke();
    ctx.globalAlpha = baseAlpha;

    // ---- глаз ----
    ctx.save();
    ctx.fillStyle = S.eyeRing || '#f7ecda';
    ctx.beginPath();
    ctx.arc(15.4, -11.6, 3.3, 0, TAU);
    ctx.fill();
    ctx.globalAlpha = baseAlpha * 0.25;
    ctx.strokeStyle = S.outline;
    ctx.lineWidth = 0.7;
    ctx.stroke();
    ctx.globalAlpha = baseAlpha;
    ctx.fillStyle = S.iris || '#e8b64d';
    ctx.beginPath();
    ctx.arc(15.6, -11.6, 2.05, 0, TAU);
    ctx.fill();
    ctx.fillStyle = '#14181c';
    ctx.beginPath();
    ctx.arc(15.9, -11.6, 1.05, 0, TAU);
    ctx.fill();
    ctx.fillStyle = 'rgba(255,255,255,0.95)';
    ctx.beginPath();
    ctx.arc(16.3, -12.15, 0.6, 0, TAU);
    ctx.fill();
    ctx.globalAlpha = baseAlpha * 0.7;
    ctx.beginPath();
    ctx.arc(15.1, -10.9, 0.28, 0, TAU);
    ctx.fill();
    ctx.globalAlpha = baseAlpha;
    ctx.strokeStyle = S.outline;
    ctx.globalAlpha = baseAlpha * 0.4;
    ctx.lineWidth = 0.8;
    ctx.beginPath();
    ctx.arc(15.4, -11.6, 3.1, Math.PI * 1.05, Math.PI * 1.9);
    ctx.stroke();
    ctx.restore();

    // ---- рим-лайт ----
    ctx.save();
    ctx.globalAlpha = baseAlpha * 0.55;
    ctx.strokeStyle = 'rgba(255,255,255,0.55)';
    ctx.lineWidth = 0.9;
    ctx.beginPath();
    ctx.ellipse(0, 0, 16.2, 12.1, -0.05, Math.PI * 1.12, Math.PI * 1.82);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(12, -8, 9.0, Math.PI * 1.12, Math.PI * 1.86);
    ctx.stroke();
    ctx.globalAlpha = baseAlpha * 0.28;
    ctx.strokeStyle = 'rgba(255,240,210,0.9)';
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.ellipse(0, 0, 16.6, 12.5, -0.05, Math.PI * 1.16, Math.PI * 1.76);
    ctx.stroke();
    ctx.restore();

    ctx.restore();
  }
  /* ========================= частицы ============================== */

  class Particle {
    constructor() {
      this.active = false;
      this.x = 0;
      this.y = 0;
      this.vx = 0;
      this.vy = 0;
      this.life = 0;
      this.maxLife = 1;
      this.size = 2;
      this.rot = 0;
      this.vr = 0;
      this.color = '#fff';
      this.kind = 'feather';
      this.gravity = 220;
    }
  }

  class Particles {
    constructor(max = 240) {
      this.max = max;
      this.items = [];
      for (let i = 0; i < max; i++) this.items.push(new Particle());
      this.cursor = 0;
      this.activeCount = 0;
    }

    spawn(cfg) {
      if (!this.max) return;
      const p = this.items[this.cursor];
      this.cursor = (this.cursor + 1) % this.items.length;
      if (!p.active) this.activeCount++;
      p.active = true;
      p.x = cfg.x;
      p.y = cfg.y;
      p.vx = cfg.vx || 0;
      p.vy = cfg.vy || 0;
      p.life = cfg.life || 1;
      p.maxLife = p.life;
      p.size = cfg.size || 2.5;
      p.rot = cfg.rot || Math.random() * TAU;
      p.vr = cfg.vr != null ? cfg.vr : rand(-4, 4);
      p.color = cfg.color || '#ffd166';
      p.kind = cfg.kind || 'feather';
      p.gravity = cfg.gravity != null ? cfg.gravity : 220;
    }

    flap(x, y, color) {
      for (let i = 0; i < 3; i++) {
        this.spawn({
          x: x - 12,
          y: y + rand(-4, 6),
          vx: rand(-80, -30),
          vy: rand(-30, 40),
          life: rand(0.5, 0.9),
          size: rand(1.8, 3.4),
          color,
          kind: 'feather',
          gravity: 140
        });
      }
    }

    crash(x, y, color) {
      for (let i = 0; i < 16; i++) {
        const a = Math.random() * TAU;
        const s = rand(40, 240);
        this.spawn({
          x,
          y,
          vx: Math.cos(a) * s,
          vy: Math.sin(a) * s - 60,
          life: rand(0.6, 1.3),
          size: rand(2, 4.6),
          color,
          kind: i % 3 === 0 ? 'spark' : 'feather',
          gravity: 320
        });
      }
    }

    sparkle(x, y, color) {
      for (let i = 0; i < 8; i++) {
        const a = Math.random() * TAU;
        const s = rand(30, 130);
        this.spawn({
          x,
          y,
          vx: Math.cos(a) * s,
          vy: Math.sin(a) * s,
          life: rand(0.3, 0.7),
          size: rand(1.5, 3),
          color,
          kind: 'spark',
          gravity: 60
        });
      }
    }

    trail(x, y, color, kind) {
      this.spawn({
        x: x + rand(-4, 4),
        y: y + rand(-6, 6),
        vx: rand(-95, -45),
        vy: rand(-16, 16),
        life: rand(0.26, 0.5),
        size: rand(1.2, 2.3),
        color,
        kind: kind || 'spark',
        gravity: 8
      });
    }

    update(dt) {
      if (this.activeCount === 0) return;
      for (let i = 0; i < this.items.length; i++) {
        const p = this.items[i];
        if (!p.active) continue;
        p.life -= dt;
        if (p.life <= 0) {
          p.active = false;
          this.activeCount = Math.max(0, this.activeCount - 1);
          continue;
        }
        p.vy += p.gravity * dt;
        p.vx *= 1 - Math.min(0.9, dt * 1.6);
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        p.rot += p.vr * dt;
      }
    }

    draw(ctx) {
      if (this.activeCount === 0) return;
      for (let i = 0; i < this.items.length; i++) {
        const p = this.items[i];
        if (!p.active) continue;
        const a = clamp(p.life / p.maxLife, 0, 1);
        ctx.save();
        ctx.globalAlpha = a;
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot);
        ctx.fillStyle = p.color;
        if (p.kind === 'spark') {
          ctx.beginPath();
          ctx.arc(0, 0, p.size * 0.7, 0, TAU);
          ctx.fill();
        } else {
          ctx.beginPath();
          ctx.ellipse(0, 0, p.size * 1.9, p.size * 0.75, 0, 0, TAU);
          ctx.fill();
        }
        ctx.restore();
      }
    }

    reset() {
      for (const p of this.items) p.active = false;
      this.activeCount = 0;
    }
  }

  /* ======================= трубы и геометрия ====================== */

  class Pipe {
    constructor(index) {
      this.index = index;
      this.x = FIRST_PIPE + index * SPACING;
      this.gapY = 300;
      this.fruit = 0;
      this.fy = 300;
      this.sway = 0;
      this.gap = GAP;
    }

    static create(seed, index) {
      const rnd = pipeRandom(seed, index);
      const p = new Pipe(index);
      // Чем быстрее темп, тем меньше разброс высот: длинные перелёты
      // между крайними проёмами остаются выполнимыми.
      const tighten = Math.min(60, Math.floor(Math.max(0, index) / 10) * 6);
      const minCenter = 108 + tighten;
      const maxCenter = GROUND_Y - 108 - tighten;
      p.gapY = minCenter + rnd() * (maxCenter - minCenter);
      p.sway = rnd() * TAU;
      // С ростом скорости проём чуть расширяется: разгон чувствуется,
      // но перелёты между далёкими по высоте трубами остаются выполнимыми.
      p.gap = GAP + Math.min(20, Math.floor(Math.max(0, index) / 10) * 2.5);

      const roll = rnd();
      if (roll < 0.15) p.fruit = 1; // банан +1
      else if (roll < 0.23) p.fruit = 2; // манго +3
      else if (roll < 0.265) p.fruit = 3; // звезда

      p.fy = clamp(p.gapY + (rnd() - 0.5) * 52, p.gapY - p.gap / 2 + 26, p.gapY + p.gap / 2 - 26);

      // Золотое кольцо появляется через каждые четыре трубы.
      // Его высота детерминирована seed'ом: ежедневный и сетевой режимы честные.
      p.ring = index % 4 === 2;
      p.ringY = clamp(
        p.gapY + (rnd() - 0.5) * Math.min(76, p.gap * 0.34),
        p.gapY - p.gap / 2 + 30,
        p.gapY + p.gap / 2 - 30
      );
      return p;
    }

    topHeight() {
      return this.gapY - this.gap / 2;
    }

    bottomY() {
      return this.gapY + this.gap / 2;
    }
  }

  class PipeField {
    constructor(seed) {
      this.seed = seed >>> 0;
      this.cache = new Map();
    }

    get(index) {
      let p = this.cache.get(index);
      if (!p) {
        p = Pipe.create(this.seed, index);
        this.cache.set(index, p);
      }
      return p;
    }

    range(distance, padding = 140) {
      const base = Math.floor((distance - FIRST_PIPE + BIRD_X) / SPACING);
      // На широком экране впереди должно быть видно больше труб.
      const ahead = Math.ceil((VW + 260) / SPACING);
      return {
        from: Math.max(0, base - 2),
        to: Math.max(0, base + ahead)
      };
    }

    visible(distance) {
      const out = [];
      const r = this.range(distance);
      for (let i = r.from; i <= r.to; i++) {
        const p = this.get(i);
        const sx = BIRD_X + (p.x - distance);
        if (sx > -PIPE_W - 60 && sx < VW + 60) out.push({ pipe: p, sx });
      }
      return out;
    }

    // Круг против прямоугольников труб. Возвращает трубу при столкновении.
    hitTest(distance, y, r = BIRD_R * 0.86) {
      const rng = this.range(distance);
      for (let i = rng.from; i <= rng.to; i++) {
        const p = this.get(i);
        const sx = BIRD_X + (p.x - distance);
        if (sx > BIRD_X + r || sx + PIPE_W < BIRD_X - r) continue;

        const topH = p.topHeight();
        if (circleRect(BIRD_X, y, r, sx, -400, PIPE_W, topH + 400)) return p;
        if (circleRect(BIRD_X, y, r, sx, p.bottomY(), PIPE_W, GROUND_Y - p.bottomY() + 60)) return p;
      }
      return null;
    }
  }

  function circleRect(cx, cy, r, rx, ry, rw, rh) {
    const nx = clamp(cx, rx, rx + rw);
    const ny = clamp(cy, ry, ry + rh);
    const dx = cx - nx;
    const dy = cy - ny;
    return dx * dx + dy * dy <= r * r;
  }

  /* ========================= попугай ============================== */

  class Parrot {
    constructor(species = 'ara') {
      this.species = species;
      this.reset(0);
    }

    reset(offsetDistance = 0) {
      this.y = 300;
      this.vy = 0;
      this.distance = offsetDistance;
      this.alive = true;
      this.rot = 0;
      this.spin = 0;
      this.score = 0;
      this.pipes = 0;
      this.invUntil = 0;
      this.wing = Math.random() * TAU;
      this.wingKick = 0;
      this.collected = new Set();
      this.ringStreak = 0;
      this.fruits = 0;
      this.rings = 0;
      this.nearMisses = 0;
      this.deadAt = 0;
    }

    flap() {
      if (!this.alive) return false;
      this.vy = FLAP_V;
      this.wingKick = 1;
      this.wing = 0;
      return true;
    }

    // Физика детерминирована: фиксированный шаг + отсутствие случайности.
    step(dt, speed = SPEED) {
      this.wing += dt * 15;
      this.wingKick *= Math.pow(0.02, dt);

      if (this.alive) {
        this.vy = Math.min(MAX_FALL, this.vy + GRAVITY * dt);
        this.y += this.vy * dt;
        this.distance += speed * dt;
        this.rot = clamp(this.vy / 900, -0.55, 1.15);
      } else {
        this.vy = Math.min(MAX_FALL, this.vy + GRAVITY * dt);
        this.y = Math.min(GROUND_Y - BIRD_R, this.y + this.vy * dt);
        if (this.y >= GROUND_Y - BIRD_R) {
          this.y = GROUND_Y - BIRD_R;
          this.vy = 0;
        }
        this.spin += dt * 3.4;
        this.rot += dt * 3.4;
      }
    }

    snapshot(tick) {
      return {
        tick,
        y: this.y,
        v: this.vy,
        d: this.distance,
        sc: this.score,
        p: this.pipes,
        a: this.alive ? 1 : 0,
        inv: this.invUntil,
        col: Array.from(this.collected),
        rs: this.ringStreak,
        fr: this.fruits,
        rg: this.rings,
        nm: this.nearMisses
      };
    }

    restore(rec) {
      this.y = rec.y;
      this.vy = rec.v;
      this.distance = rec.d;
      this.score = rec.sc;
      this.pipes = rec.p;
      this.alive = !!rec.a;
      this.invUntil = rec.inv;
      this.collected = new Set(rec.col);
      this.ringStreak = rec.rs || 0;
      this.fruits = rec.fr || 0;
      this.rings = rec.rg || 0;
      this.nearMisses = rec.nm || 0;
    }
  }

  /* ================= история состояний (rollback) ================= */

  class SimHistory {
    constructor(capacity = 720) {
      this.capacity = capacity;
      this.records = [];
    }

    clear() {
      this.records.length = 0;
    }

    push(rec) {
      this.records.push(rec);
      if (this.records.length > this.capacity) this.records.shift();
    }

    find(tick) {
      const arr = this.records;
      if (!arr.length) return null;
      if (tick <= arr[0].tick) return arr[0];
      if (tick >= arr[arr.length - 1].tick) return arr[arr.length - 1];
      let lo = 0;
      let hi = arr.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (arr[mid].tick === tick) return arr[mid];
        if (arr[mid].tick < tick) lo = mid + 1;
        else hi = mid - 1;
      }
      return arr[Math.max(0, Math.min(arr.length - 1, hi))];
    }

    get size() {
      return this.records.length;
    }
  }

  /* ========================= сеть (Trystero) ====================== */

  // Публичные релеи — только для сигнализации (обмена SDP). Игровые данные
  // идут напрямую между браузерами по WebRTC DataChannel.
  class NetworkManager {
    constructor() {
      this.joinRoomFn = null;
      this.source = '';
      this.room = null;
      this.roomCode = '';
      this.config = null;

      this.selfId = '';
      this.selfPeerId = '';
      this.peer = null;

      this.status = 'idle';
      this.available = false;

      this.actHello = null;
      this.actState = null;
      this.actEvent = null;
      this.actAck = null;
      this.actClock = null;

      this.handlers = {
        joined: null,
        hello: null,
        state: null,
        dead: null,
        event: null,
        lost: null,
        restored: null,
        failed: null,
        status: null
      };

      this.seq = 0;
      this.lastSeqSeen = -1;
      this.peerSamples = [];
      this.gameBest = 0;
      this.gameWins = 0;

      this.eventSeq = 0;
      this.pending = new Map();
      this.ackQueue = [];
      this.ackTimer = null;
      this.seenEvents = new Set();

      this.rtt = 0;
      this.rttSamples = [];
      this.jitter = 0;

      this.clockOffset = 0;
      this.clockSamples = [];
      this.clockCount = 0;

      this.lastHeard = 0;
      this.linkDown = false;
      this.recovering = false;
      this.reconnectDeadline = 0;
      this.reconnectTimer = null;
      this.helloRetries = 0;
      this.helloDone = false;

      this.timers = { heartbeat: null, sync: null, resend: null, hello: null };
      this.intentionalLeave = false;
    }

    attach(joinRoom, source) {
      this.joinRoomFn = typeof joinRoom === 'function' ? joinRoom : null;
      this.source = source || '';
      this.available = !!this.joinRoomFn;
      this.setStatus(this.available ? 'idle' : 'unavailable');
    }

    setStatus(status) {
      this.status = status;
      if (this.handlers.status) this.handlers.status(status);
    }

    static randomCode(len = 6) {
      const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
      let out = '';
      for (let i = 0; i < len; i++) out += alphabet[(Math.random() * alphabet.length) | 0];
      return out;
    }

    static normalizeCode(code) {
      return String(code || '')
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, '')
        .slice(0, 8);
    }

    onPeerState(fn) { this.handlers.state = fn; }
    onPeerDead(fn) { this.handlers.dead = fn; }
    onPeerEvent(fn) { this.handlers.event = fn; }
    onPeerJoin(fn) { this.handlers.joined = fn; }
    onPeerHello(fn) { this.handlers.hello = fn; }
    onPeerLost(fn) { this.handlers.lost = fn; }
    onPeerRestored(fn) { this.handlers.restored = fn; }
    onReconnectFailed(fn) { this.handlers.failed = fn; }
    onStatus(fn) { this.handlers.status = fn; }

    getPing() {
      return this.rtt;
    }

    get isConnected() {
      return !!this.peer;
    }

    // Хост выбирается детерминированно по паре userId|peerId — без
    // переговоров и без «кто первый нажал».
    isHost() {
      if (!this.peer) return true;
      // Сравниваем именно peerId: он есть у обеих сторон и не зависит от
      // того, успел ли прийти userId в контексте onPeerJoin.
      const my = this.selfPeerId || this.selfId || '';
      const other = this.peer.peerId || '';
      if (!my || !other) return true;
      return my < other;
    }

    async connect(roomCode) {
      if (!this.joinRoomFn) throw new Error('Сетевой модуль Trystero не загрузился');
      const code = NetworkManager.normalizeCode(roomCode);
      if (code.length < 4) throw new Error('Слишком короткий код комнаты');

      await this.leave(true);

      this.roomCode = code;
      this.intentionalLeave = false;
      this.helloDone = false;
      this.helloRetries = 0;
      this.lastSeqSeen = -1;
      this.peerSamples.length = 0;
      this.seenEvents.clear();
      this.pending.clear();
      this.rttSamples.length = 0;
      this.clockSamples.length = 0;
      this.clockCount = 0;
      this.clockOffset = 0;
      this.setStatus('joining');

      const fresh = /(?:\?|&)fresh=1(?:&|$)/.test(location.search);
      this.config = {
        appId: APP_ID,
        maxUsers: 2,
        identity: fresh ? 'none' : 'local',
        relayConfig: RELAY_CONFIG,
        rtcConfig: { iceServers: STUN_SERVERS },
        turnConfig: buildTurnConfig(this.settings)
      };

      try {
        this.room = this.joinRoomFn(this.config, code);
        this.bindRoom();
        const self = await this.room.getSelf();
        this.selfId = self.userId || '';
        this.selfPeerId = self.peerId || '';
        this.setStatus('waiting');
        this.startLoops();
        this.gameToast('Комната создана. Ждём соперника.');
      } catch (err) {
        console.warn('[ParrotFlap] join failed', err);
        this.setStatus('error');
        throw err;
      }
    }

    bindRoom() {
      const room = this.room;
      if (!room) return;

      this.actHello = room.makeAction('pf-hello');
      this.actState = room.makeAction('pf-state');
      this.actEvent = room.makeAction('pf-event');
      this.actAck = room.makeAction('pf-ack');
      this.actClock = room.makeAction('pf-clock');

      this.actHello.onMessage((data, ctx) => this.handleHello(data, ctx));
      this.actState.onMessage((data, ctx) => this.handleState(data, ctx));
      this.actEvent.onMessage((data, ctx) => this.handleEvent(data, ctx));
      this.actAck.onMessage((data, ctx) => this.handleAck(data, ctx));
      this.actClock.onMessage((data, ctx) => this.handleClock(data, ctx));

      room.onPeerJoin(ctx => this.handlePeerJoin(ctx));
      room.onPeerLeave(ctx => this.handlePeerLeave(ctx));
      room.onError(err => {
        const code = err && err.code;
        if (code === 'room-full') this.gameToast('Комната заполнена (максимум 2 игрока)');
        if (code === 'peer-connect-failed') {
          const hasTurn = err.turnConfigured != null
            ? !!err.turnConfigured
            : !!(this.settings && this.settings.turnUrl);
          const now = Date.now();
          if (!this.turnWarnAt || now - this.turnWarnAt > 8000) {
            this.turnWarnAt = now;
            this.gameToast(hasTurn
              ? 'Соединение не установилось даже через TURN. Проверьте TURN в настройках.'
              : 'Прямое соединение не установилось. Укажите TURN-сервер в настройках.');
            if (this.game && this.game.ui) {
              this.game.ui.showBanner(hasTurn ? 'TURN не помог' : 'Нужен TURN для этой сети', 2800);
              if (this.game.state === STATE.LOBBY) {
                this.game.ui.setLobbyStatus('Соединение не установилось. Укажи TURN в настройках.', 'bad');
              }
            }
            if (this.game && this.game.haptic) this.game.haptic(20);
          }
          return;
        }
        console.warn('[ParrotFlap] room error', code, err && err.message);
      });
    }

    gameToast(text) {
      if (this.handlers.toast) this.handlers.toast(text);
    }

    /* ------------------------ присутствие ------------------------ */

    handlePeerJoin(ctx) {
      const peerId = typeof ctx === 'string' ? ctx : ctx && ctx.peerId;
      const userId = (ctx && typeof ctx === 'object' && ctx.userId) || peerId;
      if (!peerId) return;

      const wasDown = this.linkDown || this.recovering;

      this.peer = {
        peerId,
        userId,
        name: 'Соперник',
        species: 'grey'
      };
      this.lastHeard = now();
      this.linkDown = false;
      this.recovering = false;
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      this.setStatus('connected');
      this.sendHello(false);
      this.sendClockQuery();
      this.ping();

      if (this.handlers.joined) this.handlers.joined(this.peer);
      if (wasDown && this.handlers.restored) this.handlers.restored(this.peer);
    }

    handlePeerLeave(ctx) {
      const peerId = typeof ctx === 'string' ? ctx : ctx && ctx.peerId;
      if (this.peer && peerId && this.peer.peerId !== peerId) return;
      this.peer = null;
      if (this.intentionalLeave) return;
      this.beginRecovery('leave');
    }

    sendHello(isAck) {
      if (!this.actHello) return;
      this.safeSend(this.actHello, {
        v: 1,
        nm: this.gameName || 'Попугай',
        sp: this.gameSpecies || 'ara',
        bs: this.gameBest | 0,
        w: this.gameWins | 0,
        ack: isAck ? 1 : 0
      });
    }

    handleHello(data, ctx) {
      if (!data) return;
      this.lastHeard = now();
      if (this.peer) {
        this.peer.name = String(data.nm || 'Соперник').slice(0, 16);
        this.peer.species = SPECIES[data.sp] ? data.sp : 'grey';
        this.peer.bestScore = Math.max(0, Number(data.bs) || 0);
        this.peer.wins = Math.max(0, Number(data.w) || 0);
      }
      if (!data.ack) this.sendHello(true);
      if (!this.helloDone) {
        this.helloDone = true;
        if (this.handlers.hello) this.handlers.hello(this.peer);
      }
    }

    /* ------------------------- состояние ------------------------ */

    sendState(payload) {
      if (!this.actState || !this.peer) return;
      this.seq++;
      this.safeSend(this.actState, Object.assign({ s: this.seq, t: now() }, payload));
    }

    handleState(data) {
      if (!data) return;
      this.lastHeard = now();
      this.linkDown = false;

      // Эмуляция unreliable-канала: устаревшие снапшоты выбрасываем.
      // Позиции теряют смысл за 50 мс, поэтому порядок важнее полноты.
      const seq = data.s | 0;
      if (seq <= this.lastSeqSeen) return;
      this.lastSeqSeen = seq;

      const sample = {
        at: now(),
        y: data.y,
        v: data.v,
        d: data.d,
        sc: data.sc | 0,
        a: data.a ? 1 : 0,
        inv: data.i ? 1 : 0
      };
      this.peerSamples.push(sample);
      if (this.peerSamples.length > 24) this.peerSamples.shift();

      if (this.handlers.state) this.handlers.state(sample, data);
    }

    /* -------------------- критические события -------------------- */

    sendEvent(type, extra) {
      if (!this.actEvent || !this.peer) return null;
      const id = this.eventSeq.toString(36) + '.' + Math.random().toString(36).slice(2, 6);
      this.eventSeq++;
      const payload = Object.assign({ id, type, t: now() }, extra || {});
      this.pending.set(id, { payload, tries: 0, next: 0 });
      this.dispatch(payload);
      return id;
    }

    dispatch(payload) {
      this.safeSend(this.actEvent, payload);
      const rec = this.pending.get(payload.id);
      if (rec) {
        rec.tries++;
        rec.next = now() + 450;
      }
    }

    handleEvent(data) {
      if (!data || !data.id) return;
      this.lastHeard = now();
      this.linkDown = false;

      // Подтверждаем получение — даже дубликат (отправитель просто не увидел ack).
      this.ackQueue.push(data.id);
      this.flushAcksSoon();

      if (this.seenEvents.has(data.id)) return;
      this.seenEvents.add(data.id);
      if (this.seenEvents.size > 600) {
        this.seenEvents.clear();
        this.seenEvents.add(data.id);
      }

      if (data.type === 'DEATH' && this.handlers.dead) this.handlers.dead(data);
      if (this.handlers.event) this.handlers.event(data);
    }

    flushAcksSoon() {
      if (this.ackTimer) return;
      this.ackTimer = setTimeout(() => {
        this.ackTimer = null;
        const ids = this.ackQueue.splice(0, 80);
        if (ids.length && this.actAck) this.safeSend(this.actAck, { ids });
      }, 25);
    }

    handleAck(data) {
      if (!data || !Array.isArray(data.ids)) return;
      this.lastHeard = now();
      for (const id of data.ids) this.pending.delete(id);
    }

    resendPending() {
      if (!this.peer) return;
      const t = now();
      for (const [id, rec] of this.pending) {
        if (t >= rec.next) {
          if (rec.tries >= 8) {
            this.pending.delete(id);
          } else {
            this.dispatch(rec.payload);
          }
        }
      }
    }

    /* -------------------------- часы ---------------------------- */

    sendClockQuery() {
      if (!this.actClock || !this.peer) return;
      this.safeSend(this.actClock, { k: 'q', t0: now() });
    }

    handleClock(data) {
      if (!data) return;
      this.lastHeard = now();
      if (data.k === 'q') {
        const t1 = now();
        this.safeSend(this.actClock, { k: 'a', t0: data.t0, t1, t2: now() });
        return;
      }
      if (data.k !== 'a') return;

      const t3 = now();
      const rtt = (t3 - data.t0) - (data.t2 - data.t1);
      const offset = ((data.t1 - data.t0) + (data.t2 - t3)) / 2;
      if (rtt < 0 || rtt > 4000) return;

      this.clockSamples.push({ rtt, offset });
      this.clockSamples.sort((a, b) => a.rtt - b.rtt);
      this.clockSamples = this.clockSamples.slice(0, 6);
      this.clockCount++;

      // Смещение берём по самым «быстрым» замерам: у них меньше всего
      // асимметрии, а значит точнее оценка.
      const best = this.clockSamples.slice(0, 3).map(s => s.offset).sort((a, b) => a - b);
      this.clockOffset = best[(best.length / 2) | 0] || 0;
    }

    // Время соперника → локальное время.
    toLocal(peerTime) {
      return peerTime - this.clockOffset;
    }

    clockReady() {
      return this.clockCount >= 2;
    }

    /* -------------------------- пинг ---------------------------- */

    async ping() {
      if (!this.room || !this.peer) return 0;
      try {
        const ms = await this.room.ping(this.peer.peerId);
        if (typeof ms === 'number' && isFinite(ms) && ms >= 0) {
          this.rtt = ms;
          this.lastHeard = now();
          this.linkDown = false;
          const arr = this.rttSamples;
          arr.push(ms);
          if (arr.length > 8) arr.shift();
          if (arr.length > 2) {
            let sum = 0;
            for (let i = 1; i < arr.length; i++) sum += Math.abs(arr[i] - arr[i - 1]);
            this.jitter = sum / (arr.length - 1);
          }
          return ms;
        }
      } catch (err) {
        /* пир уже ушёл — heartbeat разберётся */
      }
      return 0;
    }

    // Адаптивный буфер интерполяции: чем больше RTT и джиттер, тем глубже
    // смотрим в прошлое. 88 мс — нижняя граница для 20 Гц снапшотов.
    interpDelay() {
      const rttPart = Math.min(420, Math.max(0, this.rtt)) * 0.22;
      const jitterPart = Math.min(120, this.jitter) * 1.3;
      return clamp(88 + rttPart + jitterPart, 88, 280);
    }

    /* --------------------- циклы и восстановление ---------------- */

    startLoops() {
      this.stopLoops();
      this.timers.heartbeat = setInterval(() => this.heartbeatTick(), 1000);
      this.timers.sync = setInterval(() => {
        if (!this.peer) return;
        this.sendClockQuery();
        this.ping();
      }, 2000);
      this.timers.resend = setInterval(() => this.resendPending(), 500);
    }

    stopLoops() {
      for (const k of Object.keys(this.timers)) {
        if (this.timers[k]) clearInterval(this.timers[k]);
        this.timers[k] = null;
      }
      if (this.ackTimer) {
        clearTimeout(this.ackTimer);
        this.ackTimer = null;
      }
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
    }

    heartbeatTick() {
      if (!this.peer || this.linkDown || this.intentionalLeave) return;
      if (now() - this.lastHeard > 5000) {
        this.linkDown = true;
        this.beginRecovery('timeout');
      }
    }

    beginRecovery(reason) {
      if (this.intentionalLeave || !this.joinRoomFn || !this.roomCode) return;
      if (this.recovering) return;
      this.recovering = true;
      this.reconnectDeadline = now() + 10000;
      this.setStatus('reconnecting');
      if (this.handlers.lost) this.handlers.lost(reason);
      this.attemptReconnect();
    }

    async attemptReconnect() {
      if (!this.recovering || this.intentionalLeave) return;
      if (now() > this.reconnectDeadline) {
        this.recovering = false;
        this.setStatus('offline');
        // Важно закрыть последнюю попытку: иначе MQTT-клиент будет
        // бесконечно переподключаться к публичным брокерам и сыпать
        // ошибками в консоль.
        const dead = this.room;
        this.room = null;
        this.peer = null;
        this.stopLoops();
        if (dead) {
          try {
            await dead.leave();
          } catch (err) {
            /* ignore */
          }
        }
        if (this.handlers.failed) this.handlers.failed();
        return;
      }

      const old = this.room;
      this.room = null;
      if (old) {
        try {
          await old.leave();
        } catch (err) {
          /* ignore */
        }
      }
      this.peer = null;
      this.lastSeqSeen = -1;
      this.peerSamples.length = 0;
      this.helloDone = false;

      try {
        this.room = this.joinRoomFn(this.config, this.roomCode);
        this.bindRoom();
        await this.room.getSelf();
      } catch (err) {
        /* следующая попытка */
      }

      this.reconnectTimer = setTimeout(() => this.attemptReconnect(), 3000);
    }

    extendRecovery(ms) {
      this.reconnectDeadline = now() + (ms || 10000);
      if (!this.recovering) {
        this.recovering = true;
        this.attemptReconnect();
      }
    }

    async leave(silent) {
      this.stopLoops();
      this.intentionalLeave = !silent;
      this.peer = null;
      this.linkDown = false;
      this.recovering = false;
      const room = this.room;
      this.room = null;
      if (room) {
        try {
          await room.leave();
        } catch (err) {
          /* ignore */
        }
      }
      this.setStatus('idle');
    }

    safeSend(action, data, options) {
      if (!action) return;
      try {
        const p = action.send(data, options);
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch (err) {
        /* соединение уже закрыто */
      }
    }
  }

  /* ================= публичное «облако» (MQTT) ===================
     Отдельный MQTT-клиент к публичному брокеру. Retained-топики дают
     то, чего не может WebRTC-меш: список открытых комнат и глобальные
     рекорды видны сразу после подписки, даже если авторы уже офлайн.

     ВАЖНО: канал публичный. Любой может опубликовать свой результат,
     поэтому это дружеский рейтинг без античита, а не турнирная таблица. */

  const CLOUD_PREFIX = 'parrotflap/p2p/v1';
  // Публичные брокеры: при недоступности одного пробуем следующий.
  const CLOUD_BROKERS = [
    'wss://broker.emqx.io:8084/mqtt',
    'wss://broker.hivemq.com:8884/mqtt',
    'wss://public:public@public.cloud.shiftr.io'
  ];

  // Общая база рейтинга: один узел на всех игроков. Пишем только свою запись
  // /lb/<pid>, читаем весь /lb. Правила проверяют формат на стороне Firebase.
  const FB_URL = 'https://parrotflap-lb-default-rtdb.europe-west1.firebasedatabase.app';
  const FB_SYNC_MS = 25000;

  class CloudService {
    constructor(game) {
      this.game = game;
      this.connectFn = null;
      this.client = null;
      this.state = 'off'; // off | connecting | on
      this.ready = false;
      this.rooms = new Map();
      this.scores = new Map();
      this.myRoom = null;
      this.roomTimer = null;
      this.pruneTimer = null;
      this.listeners = [];
      this.pid = this.loadPid();
      this.lastScorePublish = 0;
      this.brokerIdx = 0;
      this.watchdog = null;
      this.republishTimer = null;
      this.disconnectedAt = 0;
      this.fbReady = false;
      this.fbTimer = null;
      this.fbLastPush = 0;
      this.fbLastPull = 0;
      this.loadPeers();
    }

    loadPid() {
      // ?fresh=1 — отдельная identity для второго окна на том же устройстве.
      // sessionStorage живёт в пределах вкладки, поэтому два окна с этим
      // параметром считаются разными игроками и в глобальной таблице.
      const fresh = /(?:\?|&)fresh=1(?:&|$)/.test(location.search);
      let store = null;
      try {
        store = fresh ? window.sessionStorage : window.localStorage;
      } catch (err) {
        store = null;
      }
      let pid = '';
      try {
        pid = (store && store.getItem('parrotflap.pid')) || '';
      } catch (err) {
        pid = '';
      }
      if (!/^[a-z0-9]{6,24}$/.test(pid)) {
        pid = 'p' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
        try {
          if (store) store.setItem('parrotflap.pid', pid);
        } catch (err) {
          /* ignore */
        }
      }
      return pid;
    }

    loadPeers() {
      const saved = loadJSON('parrotflap.peers.v1', {});
      if (!saved || typeof saved !== 'object') return;
      for (const id of Object.keys(saved)) {
        const e = saved[id];
        if (!e || typeof e !== 'object') continue;
        this.scores.set(id, {
          id,
          name: String(e.name || 'Соперник').slice(0, 16),
          score: Math.max(0, Number(e.score) || 0),
          wins: Math.max(0, Number(e.wins) || 0),
          at: Number(e.at) || 0,
          species: SPECIES[e.species] ? e.species : 'ara',
          peer: true
        });
      }
    }

    savePeers() {
      const obj = {};
      for (const [id, e] of this.scores) {
        if (e.peer) {
          obj[id] = {
            name: e.name,
            score: e.score,
            wins: e.wins,
            at: e.at,
            species: e.species
          };
        }
      }
      saveJSON('parrotflap.peers.v1', obj);
    }

    // Счёт соперника, полученный по P2P (hello / PROFILE). Работает даже
    // когда публичный MQTT-брокер недоступен.
    addPeerProfile(peer) {
      if (!peer || !peer.peerId) return;
      const id = 'peer:' + peer.peerId;
      const name = String(peer.name || 'Соперник').slice(0, 16);

      // Оставляем одну запись на имя: peerId живёт только одну сессию.
      for (const [oldId, e] of Array.from(this.scores)) {
        if (e.peer && oldId !== id && e.name === name) this.scores.delete(oldId);
      }

      this.scores.set(id, {
        id,
        name,
        score: Math.max(0, peer.bestScore | 0),
        wins: Math.max(0, peer.wins | 0),
        at: now(),
        species: SPECIES[peer.species] ? peer.species : 'ara',
        peer: true
      });

      // Не даём списку соперников расти бесконечно.
      const peers = Array.from(this.scores)
        .filter(([, e]) => e.peer)
        .sort((a, b) => (a[1].at || 0) - (b[1].at || 0));
      while (peers.length > 40) {
        const [oldId] = peers.shift();
        this.scores.delete(oldId);
      }

      this.savePeers();
      this.emit();
    }

    init(connectFn) {
      this.connectFn = typeof connectFn === 'function' ? connectFn : null;
      this.fbInit();
      if (!this.connectFn) {
        this.state = 'off';
        this.emit();
        return;
      }
      this.connect();
      this.pruneTimer = setInterval(() => this.prune(), 4000);
    }

    /* --- общая база (Firebase Realtime Database, REST) --- */

    // Общий рейтинг доступен, если жива хотя бы одна из двух опор:
    // Firebase (единая база) или публичный MQTT.
    get online() {
      return this.fbReady || this.state === 'on';
    }

    fbInit() {
      if (!FB_URL) return;
      this.fbPull(true);
      if (this.fbTimer) clearInterval(this.fbTimer);
      this.fbTimer = setInterval(() => this.fbPull(), FB_SYNC_MS);
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden) this.fbPull();
      });
    }

    async fbPull(force) {
      if (document.hidden && !force) return;
      const t = now();
      if (!force && t - this.fbLastPull < 8000) return;
      this.fbLastPull = t;
      try {
        const res = await fetch(FB_URL + '/lb.json', { cache: 'no-store' });
        if (!res.ok) throw new Error('http ' + res.status);
        const data = await res.json();
        this.fbReady = true;
        if (data && typeof data === 'object') {
          for (const id of Object.keys(data)) this.fbApply(id, data[id]);
        }
        this.emit();
      } catch (err) {
        this.fbReady = false;
      }
    }

    fbApply(id, raw) {
      if (!raw || typeof raw !== 'object') return;
      const at = Number(raw.t) || 0;
      const prev = this.scores.get(id);
      if (prev && prev.at > at) return;
      this.scores.set(id, {
        id,
        name: String(raw.n || 'Попугай').slice(0, 24),
        score: Math.max(0, Number(raw.s) || 0),
        wins: Math.max(0, Number(raw.w) || 0),
        at,
        species: prev && SPECIES[prev.species] ? prev.species : 'ara',
        daily: raw.d && typeof raw.d === 'object'
          ? { t: String(raw.d.t || ''), s: Math.max(0, Number(raw.d.s) || 0) }
          : null,
        remote: true
      });
    }

    fbPush(force) {
      if (!FB_URL) return;
      const t = now();
      if (!force && t - this.fbLastPush < 3000) return;
      this.fbLastPush = t;
      const lb = this.game.lb;
      const body = JSON.stringify({
        n: (this.game.settings.name || 'Попугай').slice(0, 24),
        s: lb.soloBest,
        w: lb.data.session.wins,
        t,
        d: lb.dailyInfo()
      });
      fetch(FB_URL + '/lb/' + this.pid + '.json', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body
      }).then(res => {
        this.fbReady = res.ok;
      }).catch(() => {
        this.fbReady = false;
      });
    }

    teardownClient() {
      if (this.watchdog) {
        clearTimeout(this.watchdog);
        this.watchdog = null;
      }
      if (this.republishTimer) {
        clearInterval(this.republishTimer);
        this.republishTimer = null;
      }
      if (this.client) {
        const old = this.client;
        this.client = null;
        try {
          old.end(true);
        } catch (err) {
          /* ignore */
        }
      }
    }

    connect() {
      if (!this.connectFn) return;
      this.teardownClient();
      this.state = 'connecting';
      this.ready = false;
      this.emit();

      const url = CLOUD_BROKERS[this.brokerIdx % CLOUD_BROKERS.length];
      let client;
      try {
        client = this.connectFn(url, {
          clientId: 'pf-' + this.pid + '-' + Math.random().toString(16).slice(2, 7),
          clean: true,
          keepalive: 30,
          reconnectPeriod: 5000,
          connectTimeout: 9000
        });
      } catch (err) {
        this.state = 'off';
        this.emit();
        return;
      }
      this.client = client;

      // Брокер не ответил за 14 секунд — пробуем следующий.
      this.watchdog = setTimeout(() => {
        if (!this.ready) {
          this.brokerIdx++;
          this.connect();
        }
      }, 14000);

      client.on('connect', () => {
        if (this.client !== client) return;
        this.ready = true;
        this.state = 'on';
        this.disconnectedAt = 0;
        if (this.watchdog) {
          clearTimeout(this.watchdog);
          this.watchdog = null;
        }
        try {
          client.subscribe(CLOUD_PREFIX + '/rooms/+', { qos: 0 });
          client.subscribe(CLOUD_PREFIX + '/scores/+', { qos: 0 });
        } catch (err) {
          /* ignore */
        }

        // Даём сессии стабилизироваться и публикуем с QoS 1.
        setTimeout(() => {
          if (this.client !== client || !this.ready) return;
          if (this.myRoom) this.publishRoom();
          this.publishScore(true);
        }, 700);

        if (this.republishTimer) clearInterval(this.republishTimer);
        this.republishTimer = setInterval(() => {
          if (!this.ready) return;
          this.publishScore(true);
          if (this.myRoom) this.publishRoom();
        }, 45000);

        this.emit();
      });

      client.on('message', (topic, payload) => {
        try {
          this.onMessage(String(topic), payload ? payload.toString() : '');
        } catch (err) {
          /* ignore */
        }
      });
      client.on('close', () => {
        if (this.client !== client) return;
        this.ready = false;
        this.disconnectedAt = now();
        this.state = this.state === 'off' ? 'off' : 'connecting';
        this.emit();
      });
      client.on('offline', () => {
        if (this.client !== client) return;
        this.ready = false;
        this.state = 'connecting';
        this.emit();
      });
      client.on('error', () => {});
    }

    reconnect() {
      this.brokerIdx++;
      this.connect();
    }

    onMessage(topic, text) {
      const parts = topic.split('/');
      if (parts.length < 5) return;
      const kind = parts[3];
      const id = parts[4];
      if (!id) return;

      if (!text) {
        if (kind === 'rooms' && this.rooms.delete(id)) this.emit();
        return;
      }

      let d;
      try {
        d = JSON.parse(text);
      } catch (err) {
        return;
      }
      if (!d || typeof d !== 'object') return;

      if (kind === 'rooms') {
        if (d.c !== id) return;
        const ts = Number(d.t) || 0;
        if (!ts) return;
        this.addRoom({
          code: id,
          name: String(d.n || 'Игрок').slice(0, 16),
          mode: String(d.m || 'last'),
          ts,
          open: d.o !== 0,
          viaLobby: false
        });
      } else if (kind === 'scores') {
        if (d.i !== id) return;
        this.scores.set(id, {
          id,
          name: String(d.n || 'Попугай').slice(0, 16),
          score: Math.max(0, Math.min(999999, Number(d.s) || 0)),
          wins: Math.max(0, Math.min(99999, Number(d.w) || 0)),
          at: Number(d.a) || 0,
          species: SPECIES[d.sp] ? d.sp : 'ara',
          daily: d.d && typeof d.d === 'object'
            ? { t: String(d.d.t || ''), s: Math.max(0, Number(d.d.s) || 0) }
            : null
        });
        this.emit();
      }
    }

    prune() {
      const t = now();
      if (!this.ready && this.disconnectedAt && t - this.disconnectedAt > 22000) {
        this.disconnectedAt = 0;
        this.brokerIdx++;
        this.connect();
        return;
      }
      let changed = false;
      for (const [code, room] of this.rooms) {
        if (t - room.ts > 26000) {
          this.rooms.delete(code);
          changed = true;
        }
      }
      if (changed) this.emit();
    }

    emit() {
      for (const fn of this.listeners) {
        try {
          fn(this);
        } catch (err) {
          /* ignore */
        }
      }
    }

    onChange(fn) {
      this.listeners.push(fn);
    }

    addRoom(room) {
      if (!room || !room.code) return;
      const prev = this.rooms.get(room.code);
      if (prev && (prev.ts || 0) > (room.ts || 0)) return;
      this.rooms.set(room.code, Object.assign({}, prev, room));
      this.emit();
    }

    removeRoom(code, force) {
      if (!code) return;
      if (this.rooms.delete(code) || force) this.emit();
    }

    addLobbyScore(entry) {
      if (!entry || !entry.id || entry.id === this.pid) return;
      this.scores.set(entry.id, entry);
      this.emit();
    }

    roomList() {
      const t = now();
      const mine = this.myRoom ? this.myRoom.code : '';
      return Array.from(this.rooms.values())
        .filter(r => {
          if (!r.open || r.code === mine) return false;
          // комнаты из Trystero-лобби обновляются каждые 4 с,
          // из MQTT — реже, поэтому и TTL разный
          const ttl = r.viaLobby ? 12000 : 26000;
          return t - r.ts < ttl;
        })
        .sort((a, b) => b.ts - a.ts)
        .slice(0, 8);
    }

    announceRoom(info) {
      this.myRoom = {
        code: info.code,
        name: info.name || 'Хост',
        mode: info.mode || 'last'
      };
      this.publishRoom();
      if (this.roomTimer) clearInterval(this.roomTimer);
      this.roomTimer = setInterval(() => this.publishRoom(), 5000);
    }

    publishRoom() {
      if (!this.myRoom) return;
      const ts = now();
      this.rooms.set(this.myRoom.code, {
        code: this.myRoom.code,
        name: this.myRoom.name,
        mode: this.myRoom.mode,
        ts,
        open: true
      });
      if (this.ready && this.client) {
        try {
          this.client.publish(
            CLOUD_PREFIX + '/rooms/' + this.myRoom.code,
            JSON.stringify({ c: this.myRoom.code, n: this.myRoom.name, m: this.myRoom.mode, t: ts, o: 1 }),
            { qos: 1, retain: true }
          );
        } catch (err) {
          /* ignore */
        }
      }
      this.emit();
    }

    clearRoom() {
      if (this.myRoom) {
        const code = this.myRoom.code;
        if (this.ready && this.client) {
          try {
            this.client.publish(CLOUD_PREFIX + '/rooms/' + code, '', { qos: 0, retain: true });
          } catch (err) {
            /* ignore */
          }
        }
        if (this.game.lobby) this.game.lobby.sendClose(code);
        this.rooms.delete(code);
      }
      this.myRoom = null;
      if (this.roomTimer) clearInterval(this.roomTimer);
      this.roomTimer = null;
      this.emit();
    }

    publishScore(force) {
      const lb = this.game.lb;
      const entry = {
        i: this.pid,
        n: this.game.settings.name || 'Попугай',
        s: lb.soloBest,
        w: lb.data.session.wins,
        a: now(),
        sp: this.game.settings.species,
        d: lb.dailyInfo()
      };
      this.scores.set(this.pid, {
        id: this.pid,
        name: entry.n,
        score: entry.s,
        wins: entry.w,
        at: entry.a,
        species: entry.sp,
        daily: entry.d
      });
      // Держим hello-профиль в актуальном состоянии: его получают соперники
      // по P2P даже без MQTT.
      if (this.game.net) {
        this.game.net.gameBest = entry.s;
        this.game.net.gameWins = entry.w;
      }
      const t = now();
      if (!force && t - this.lastScorePublish < 1200) {
        this.emit();
        return;
      }
      this.lastScorePublish = t;
      if (this.ready && this.client) {
        try {
          this.client.publish(
            CLOUD_PREFIX + '/scores/' + this.pid,
            JSON.stringify(entry),
            { qos: 1, retain: true },
            err => {
              if (err) this.disconnectedAt = now();
            }
          );
        } catch (err) {
          /* ignore */
        }
      }
      if (this.game.lobby) this.game.lobby.sendProfile();
      this.fbPush(force);
      this.emit();
    }

    allScores() {
      // Один и тот же игрок может прийти и по MQTT, и по P2P — склеиваем
      // записи с одинаковым именем/счётом/победами.
      const byKey = new Map();
      for (const e of this.scores.values()) {
        const key = (e.name || '') + '|' + e.score + '|' + e.wins;
        const prev = byKey.get(key);
        if (!prev) byKey.set(key, e);
        else if (prev.peer && !e.peer) byKey.set(key, e);
      }
      const list = Array.from(byKey.values());

      // Одно имя у разных устройств — разводим коротким хвостом id,
      // иначе в общей таблице «Попугай» повторяется несколько раз.
      const seen = new Map();
      for (const e of list) seen.set(e.name, (seen.get(e.name) || 0) + 1);
      for (const e of list) {
        if (seen.get(e.name) > 1) {
          e.label = e.name + ' ·' + String(e.id).slice(-3).toUpperCase();
        } else {
          e.label = e.name;
        }
      }
      return list;
    }

    topScores(n = 10) {
      return this.allScores()
        .filter(e => e.score > 0)
        .sort((a, b) => b.score - a.score || b.wins - a.wins)
        .slice(0, n);
    }

    topWins(n = 10) {
      return this.allScores()
        .filter(e => e.wins > 0)
        .sort((a, b) => b.wins - a.wins || b.score - a.score)
        .slice(0, n);
    }

    topDaily(date, n = 10) {
      return this.allScores()
        .filter(e => e.daily && e.daily.t === date && e.daily.s > 0)
        .sort((a, b) => b.daily.s - a.daily.s)
        .slice(0, n);
    }

    topWeekly(n = 10) {
      const start = weekStartMs();
      return this.allScores()
        .filter(e => e.score > 0 && e.at >= start)
        .sort((a, b) => b.score - a.score || b.wins - a.wins)
        .slice(0, n);
    }

    percentile(score) {
      const list = this.allScores().filter(e => e.score > 0);
      if (!list.length) return null;
      const better = list.filter(e => e.score > (score || 0)).length;
      return {
        total: list.length,
        rank: better + 1,
        pct: Math.round(100 * (1 - better / list.length))
      };
    }
  }

  /* ======================== глобальное лобби =====================
     Отдельная Trystero-комната «world», в которой все онлайн-игроки
     обмениваются анонсами своих комнат и профилями. В отличие от MQTT,
     это тот же транспорт, что и у дуэлей, поэтому список комнат и
     глобальные записи работают даже когда публичный брокер молчит. */

  class LobbyService {
    constructor(game) {
      this.game = game;
      this.joinRoomFn = null;
      this.room = null;
      this.act = null;
      this.state = 'off';
      this.timer = null;
      this.retryTimer = null;
      this.peers = 0;
      this.counter = 0;
    }

    init(joinRoom) {
      this.joinRoomFn = typeof joinRoom === 'function' ? joinRoom : null;
      if (!this.joinRoomFn) return;
      this.join();
    }

    async join() {
      if (!this.joinRoomFn || this.room) return;
      try {
        const room = this.joinRoomFn({
          appId: 'parrotflap.p2p.duel.lobby.v1',
          relayConfig: RELAY_CONFIG,
          rtcConfig: { iceServers: STUN_SERVERS },
          turnConfig: buildTurnConfig(this.game.settings)
        }, 'world');
        this.room = room;
        this.act = room.makeAction('pf-lobby');
        this.act.onMessage(data => this.onMessage(data));

        room.onPeerJoin(() => {
          this.peers = Object.keys(room.getPeers()).length;
          this.game.onLobbyPeers(this.peers);
          this.sendAll(true);
        });
        room.onPeerLeave(() => {
          this.peers = Object.keys(room.getPeers()).length;
          this.game.onLobbyPeers(this.peers);
        });
        room.onError(() => {});

        this.state = 'on';
        if (this.timer) clearInterval(this.timer);
        this.timer = setInterval(() => this.tick(), 4000);
        this.sendAll(true);
      } catch (err) {
        this.state = 'error';
        if (err && err.message) console.warn('[ParrotFlap] lobby:', err.message);
        if (!this.retryTimer) {
          this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            this.room = null;
            this.join();
          }, 15000);
        }
      }
    }

    onMessage(data) {
      if (!data || typeof data !== 'object') return;
      const cloud = this.game.cloud;

      if (data.k === 'r' && data.c) {
        const code = String(data.c).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
        if (!code) return;
        if (data.closed) {
          cloud.removeRoom(code, true);
          return;
        }
        cloud.addRoom({
          code,
          name: String(data.n || 'Игрок').slice(0, 16),
          mode: MODE_NAMES[data.m] ? data.m : 'last',
          ts: Date.now(),
          open: true,
          viaLobby: true
        });
        return;
      }

      if (data.k === 'p' && data.i) {
        cloud.addLobbyScore({
          id: String(data.i).slice(0, 32),
          name: String(data.n || 'Попугай').slice(0, 16),
          score: Math.max(0, Math.min(999999, Number(data.s) || 0)),
          wins: Math.max(0, Math.min(99999, Number(data.w) || 0)),
          at: Date.now(),
          species: SPECIES[data.sp] ? data.sp : 'ara',
          daily: data.d && typeof data.d === 'object'
            ? { t: String(data.d.t || ''), s: Math.max(0, Number(data.d.s) || 0) }
            : null
        });
      }
    }

    tick() {
      if (!this.room) return;
      const cloud = this.game.cloud;
      if (cloud.myRoom) {
        this.send({
          k: 'r',
          c: cloud.myRoom.code,
          n: cloud.myRoom.name || 'Хост',
          m: cloud.myRoom.mode || 'last',
          t: Date.now()
        });
      }
      this.counter++;
      if (this.counter % 3 === 0) this.sendProfile();
    }

    sendProfile() {
      if (!this.room) return;
      const g = this.game;
      const daily = g.lb.dailyInfo();
      this.send({
        k: 'p',
        i: g.cloud.pid,
        n: g.settings.name || 'Попугай',
        s: g.lb.soloBest,
        w: g.lb.data.session.wins,
        sp: g.settings.species,
        d: daily
      });
    }

    sendAll(force) {
      if (!this.room) return;
      const cloud = this.game.cloud;
      if (cloud.myRoom) {
        this.send({
          k: 'r',
          c: cloud.myRoom.code,
          n: cloud.myRoom.name || 'Хост',
          m: cloud.myRoom.mode || 'last',
          t: Date.now()
        });
      }
      if (force) this.sendProfile();
    }

    sendClose(code) {
      if (!this.room || !code) return;
      this.send({ k: 'r', c: code, closed: 1 });
    }

    send(data) {
      if (!this.act) return;
      try {
        const p = this.act.send(data);
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch (err) {
        /* ignore */
      }
    }
  }

  /* ============================ интерфейс ======================== */

  class UIManager {
    constructor(game) {
      this.game = game;
      this.screens = {};
      $$('.screen').forEach(el => {
        if (el.dataset.screen) this.screens[el.dataset.screen] = el;
      });

      this.el = {
        hud: $('#hud'),
        scoreMe: $('#hud-score-me'),
        scoreOpp: $('#hud-score-opp'),
        combo: $('#hud-combo'),
        hudGoal: $('#hud-goal'),
        hudGoalLabel: $('#hud-goal-label'),
        hudGoalValue: $('#hud-goal-value'),
        hudGoalFill: $('#hud-goal-fill'),
        oppName: $('#hud-opp-name'),
        roundLabel: $('#hud-round-label'),
        series: $('#hud-series'),
        ping: $('#hud-ping'),
        buffer: $('#hud-buffer'),
        rollback: $('#hud-rollback'),
        hint: $('#hud-hint'),
        net: $('#hud-net'),
        countdown: $('#countdown'),
        countdownNum: $('#countdown-num'),
        countdownSub: $('#countdown-sub'),
        banner: $('#banner'),
        toast: $('#toast'),
        netStatus: $('#net-status'),
        lobbyWait: $('#lobby-wait'),
        lobbyCode: $('#lobby-code'),
        lobbyStatus: $('#lobby-status'),
        lobbyPeer: $('#lobby-peer'),
        lobbyPeerName: $('#lobby-peer-name'),
        btnStart: $('#btn-start'),
        roundKicker: $('#round-kicker'),
        roundTitle: $('#round-title'),
        roundSub: $('#round-sub'),
        roundScoreMe: $('#round-score-me'),
        roundScoreOpp: $('#round-score-opp'),
        roundOppLabel: $('#round-opp-label'),
        roundMedal: $('#round-medal'),
        roundGoal: $('#round-goal'),
        roundGoalLabel: $('#round-goal-label'),
        roundGoalValue: $('#round-goal-value'),
        roundGoalFill: $('#round-goal-fill'),
        seriesTrack: $('#series-track'),
        rematchStatus: $('#rematch-status'),
        btnRematch: $('#btn-rematch'),
        matchTitle: $('#match-title'),
        matchSub: $('#match-sub'),
        matchScore: $('#match-score'),
        discTitle: $('#disc-title'),
        discSub: $('#disc-sub'),
        discTimer: $('#disc-timer'),
        lbContent: $('#lb-content'),
        lbTabs: $('#lb-tabs'),
        lbConfirm: $('#lb-confirm'),
        sessionStats: $('#session-stats'),
        roomList: $('#room-list'),
        online: $('#lobby-online'),
        setTheme: $('#set-theme'),
        setSound: $('#set-sound'),
        setSpecies: $('#set-species'),
        setTrail: $('#set-trail'),
        setFrame: $('#set-frame'),
        setHaptics: $('#set-haptics'),
        setTurnUrl: $('#set-turn-url'),
        setTurnUser: $('#set-turn-user'),
        setTurnPass: $('#set-turn-pass'),
        turnTestStatus: $('#turn-test-status'),
        featherBalance: $('#feather-balance'),
        streakBadge: $('#streak-badge'),
        featherBadge: $('#feather-badge'),
        missionList: $('#mission-list'),
        setName: $('#set-name')
      };

      this.current = 'menu';
      this.bannerTimer = null;
      this.toastTimer = null;
      this.lastPing = -1;
    }

    show(name) {
      for (const key of Object.keys(this.screens)) {
        this.screens[key].hidden = key !== name;
      }
      this.current = name || '';
      if (name && this.screens[name]) this.screens[name].scrollTop = 0;
    }

    showScreen(name) {
      this.show(name);
    }

    /* --------------------------- HUD --------------------------- */

    showHud(visible) {
      this.el.hud.hidden = !visible;
    }

    updateHud() {
      const g = this.game;
      const me = g.me;
      if (!me) return;

      this.el.scoreMe.textContent = me.score;
      if (g.mode === 'solo') this.el.scoreOpp.textContent = g.lb.soloBest;
      else if (g.mode === 'daily') this.el.scoreOpp.textContent = g.lb.dailyBest(todayUTC());
      else this.el.scoreOpp.textContent = g.peerVisScore | 0;

      if (g.mode === 'solo') {
        this.el.oppName.textContent = 'Рекорд';
        this.el.roundLabel.textContent = 'Тренировка';
        this.el.series.textContent = '—';
      } else if (g.mode === 'daily') {
        this.el.oppName.textContent = 'Сегодня';
        this.el.roundLabel.textContent = 'Вызов дня';
        this.el.series.textContent = '—';
      } else {
        this.el.oppName.textContent = (g.net.peer && g.net.peer.name) || 'Соперник';
        this.el.roundLabel.textContent = 'Раунд ' + (g.round || 1);
        this.el.series.textContent = g.series.me + ' : ' + g.series.peer;
      }

      const ping = g.net.getPing();
      if (!g.net.peer) {
        this.el.ping.textContent = '— ms';
        this.el.ping.classList.remove('good', 'bad');
      } else {
        const shown = Math.round(ping);
        this.el.ping.textContent = shown + ' ms';
        this.el.ping.classList.toggle('good', shown > 0 && shown < 90);
        this.el.ping.classList.toggle('bad', shown >= 180);
        this.el.buffer.textContent = 'буфер ' + Math.round(g.net.interpDelay()) + ' мс';
      }

      this.el.rollback.textContent = 'RB ' + g.rollbackCount;
      this.el.rollback.classList.toggle('on', g.rollbackFlash > 0);
      this.el.net.hidden = g.mode !== 'online';

      const combo = me.ringStreak | 0;
      if (this.el.combo) {
        if (combo > 1) {
          this.el.combo.hidden = false;
          const b = this.el.combo.querySelector('b');
          if (b) b.textContent = '×' + combo;
          this.el.combo.classList.toggle('hot', combo >= 3);
        } else {
          this.el.combo.hidden = true;
        }
      }

      if (this.el.hudGoal) {
        const cur = g.mode === 'daily'
          ? g.lb.soloBest
          : Math.max(g.lb.soloBest, me.score);
        const next = g.mode === 'online' ? null : nextSkin(cur);
        if (next) {
          const pct = clamp((cur - next.prev) / Math.max(1, next.need - next.prev), 0, 1);
          this.el.hudGoal.hidden = false;
          this.el.hudGoalLabel.textContent = 'до «' + next.name + '»';
          this.el.hudGoalValue.textContent = (next.need - cur) + ' очк.';
          if (this.el.hudGoalFill) this.el.hudGoalFill.style.width = (pct * 100).toFixed(1) + '%';
        } else {
          this.el.hudGoal.hidden = true;
        }
      }
    }

    missionRow(item) {
      const def = MISSION_POOL.find(m => m.id === item.id);
      const label = def ? def.text(item.target) : item.id;
      const done = !!item.done;
      const row = document.createElement('div');
      row.className = 'mission-row' + (done ? ' is-done' : '');
      const head = document.createElement('div');
      head.className = 'mission-head';
      const name = document.createElement('span');
      name.textContent = label;
      const val = document.createElement('span');
      val.className = 'mission-val';
      val.textContent = done ? 'готово' : Math.min(item.progress, item.target) + '/' + item.target;
      head.appendChild(name);
      head.appendChild(val);
      const bar = document.createElement('div');
      bar.className = 'goal-bar small';
      const fill = document.createElement('i');
      fill.style.width = (Math.min(1, item.progress / Math.max(1, item.target)) * 100).toFixed(1) + '%';
      bar.appendChild(fill);
      row.appendChild(head);
      row.appendChild(bar);
      return row;
    }

    renderDailyCard() {
      const g = this.game;
      if (this.el.streakBadge) {
        const s = g.lb.effectiveStreak();
        this.el.streakBadge.textContent = 'серия ' + s + ' ' + plural(s, ['день', 'дня', 'дней']);
        this.el.streakBadge.classList.toggle('hot', s >= 3);
      }
      if (this.el.featherBadge) {
        const f = g.lb.data.feathers || 0;
        this.el.featherBadge.textContent = f + ' ' + plural(f, ['перо', 'пера', 'перьев']);
      }
      if (this.el.featherBalance) {
        const f = g.lb.data.feathers || 0;
        this.el.featherBalance.textContent = f + ' ' + plural(f, ['перо', 'пера', 'перьев']);
      }
      if (!this.el.missionList) return;
      const md = g.lb.dailyMissions(todayUTC());
      this.el.missionList.textContent = '';
      for (const item of md.list) this.el.missionList.appendChild(this.missionRow(item));
      if (md.bonus) {
        const done = document.createElement('div');
        done.className = 'mission-done';
        done.textContent = 'Все задания дня выполнены · +10 перьев';
        this.el.missionList.appendChild(done);
      }
    }

    bump(side) {
      const el = side === 'me' ? this.el.scoreMe : this.el.scoreOpp;
      if (!el) return;
      el.classList.remove('bump');
      void el.offsetWidth;
      el.classList.add('bump');
    }

    showHint(text) {
      if (!this.el.hint) return;
      this.el.hint.textContent = text;
      this.el.hint.style.animation = 'none';
      void this.el.hint.offsetWidth;
      this.el.hint.style.animation = '';
    }

    /* ------------------------ отсчёт --------------------------- */

    setCountdown(value, sub) {
      this.el.countdown.hidden = false;
      if (this.el.countdownNum.textContent !== String(value)) {
        this.el.countdownNum.textContent = value;
        this.el.countdownNum.style.animation = 'none';
        void this.el.countdownNum.offsetWidth;
        this.el.countdownNum.style.animation = '';
      }
      if (sub) this.el.countdownSub.textContent = sub;
    }

    hideCountdown() {
      this.el.countdown.hidden = true;
    }

    showBanner(text, ms = 1400) {
      this.el.banner.textContent = text;
      this.el.banner.hidden = false;
      if (this.bannerTimer) clearTimeout(this.bannerTimer);
      this.bannerTimer = setTimeout(() => {
        this.el.banner.hidden = true;
      }, ms);
    }

    hideBanner() {
      if (this.bannerTimer) clearTimeout(this.bannerTimer);
      this.bannerTimer = null;
      this.el.banner.hidden = true;
    }

    toast(text, ms = 2600) {
      this.el.toast.textContent = text;
      this.el.toast.classList.add('show');
      if (this.toastTimer) clearTimeout(this.toastTimer);
      this.toastTimer = setTimeout(() => this.el.toast.classList.remove('show'), ms);
    }

    /* ------------------- меню и лобби -------------------------- */

    setNetStatus(text, cls) {
      this.el.netStatus.textContent = text;
      this.el.netStatus.className = 'net-status' + (cls ? ' ' + cls : '');
    }

    showLobbyWaiting(code) {
      this.el.lobbyWait.hidden = false;
      this.el.lobbyCode.textContent = code;
    }

    hideLobbyWaiting() {
      this.el.lobbyWait.hidden = true;
      this.el.lobbyPeer.hidden = true;
    }

    setLobbyStatus(text, cls) {
      this.el.lobbyStatus.textContent = text;
      this.el.lobbyStatus.className = 'status-line' + (cls ? ' ' + cls : '');
    }

    showLobbyPeer(peer, canStart) {
      this.el.lobbyPeer.hidden = false;
      this.el.lobbyPeerName.textContent = (peer && peer.name) || 'Соперник';
      this.el.btnStart.hidden = !canStart;
    }

    hideLobbyPeer() {
      this.el.lobbyPeer.hidden = true;
      this.el.btnStart.hidden = true;
    }

    setOnlineCount(n) {
      if (!this.el.online) return;
      this.el.online.textContent = n > 0 ? 'в сети: ' + (n + 1) : '';
    }

    renderRooms(list, state) {
      const box = this.el.roomList;
      if (!box) return;
      box.textContent = '';

      const mine = this.game && this.game.cloud ? this.game.cloud.myRoom : null;
      if (mine && state === 'on') {
        const own = document.createElement('div');
        own.className = 'room-row is-mine';

        const main = document.createElement('span');
        main.className = 'room-main';
        const name = document.createElement('strong');
        name.textContent = 'Твоя комната';
        const mode = document.createElement('small');
        mode.textContent = MODE_NAMES[mine.mode] || 'Дуэль';
        main.appendChild(name);
        main.appendChild(mode);

        const meta = document.createElement('span');
        meta.className = 'room-meta';
        meta.textContent = 'ждём соперника';

        own.appendChild(main);
        own.appendChild(meta);
        box.appendChild(own);
      }

      if (!list || !list.length) {
        if (mine && state === 'on') return;
        const d = document.createElement('div');
        d.className = 'rooms-empty';
        if (state === 'on') d.textContent = 'Открытых комнат нет. Создай свою — её увидят все.';
        else if (state === 'connecting') d.textContent = 'Подключаюсь к списку комнат…';
        else d.textContent = 'Список комнат недоступен. Можно войти по коду вручную.';
        box.appendChild(d);
        return;
      }

      const t = Date.now();
      for (const r of list) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'room-row';
        btn.dataset.room = r.code;

        const left = document.createElement('span');
        left.className = 'room-main';
        const name = document.createElement('strong');
        name.textContent = r.name || 'Хост';
        const mode = document.createElement('small');
        mode.textContent = MODE_NAMES[r.mode] || 'Дуэль';
        left.appendChild(name);
        left.appendChild(mode);

        const meta = document.createElement('span');
        meta.className = 'room-meta';
        const enter = document.createElement('span');
        enter.className = 'enter-pill';
        enter.textContent = 'Войти';
        const age = Math.max(0, Math.round((t - r.ts) / 1000));
        const when = document.createElement('small');
        when.textContent = age < 3 ? 'сейчас' : age + ' с';
        meta.appendChild(enter);
        meta.appendChild(when);

        btn.appendChild(left);
        btn.appendChild(meta);
        box.appendChild(btn);
      }
    }

    /* --------------------- экран раунда ------------------------ */

    showRound(cfg) {
      this.el.roundKicker.textContent = cfg.kicker || '';
      this.el.roundTitle.textContent = cfg.title || '';
      this.el.roundTitle.className = cfg.tone || '';
      this.el.roundSub.textContent = cfg.sub || '';
      if (this.el.roundMedal) {
        if (cfg.medal) {
          this.el.roundMedal.hidden = false;
          this.el.roundMedal.textContent = cfg.medal.name;
          this.el.roundMedal.className = 'round-medal ' + cfg.medal.id;
        } else {
          this.el.roundMedal.hidden = true;
        }
      }
      if (this.el.roundGoal) {
        if (cfg.goal) {
          this.el.roundGoal.hidden = false;
          this.el.roundGoalLabel.textContent = cfg.goal.label;
          this.el.roundGoalValue.textContent = cfg.goal.value;
          if (this.el.roundGoalFill) this.el.roundGoalFill.style.width = (clamp(cfg.goal.pct, 0, 1) * 100).toFixed(1) + '%';
        } else {
          this.el.roundGoal.hidden = true;
        }
      }
      this.applyFrame();
      this.el.roundScoreMe.textContent = cfg.me != null ? cfg.me : 0;
      this.el.roundScoreOpp.textContent = cfg.opp != null ? cfg.opp : 0;
      this.el.roundOppLabel.textContent = cfg.oppLabel || 'Соперник';
      this.el.btnRematch.textContent = cfg.rematchLabel || 'Реванш';
      this.el.btnRematch.disabled = false;
      this.el.rematchStatus.textContent = cfg.status || '';
      this.el.rematchStatus.className = 'status-line';
      this.el.rematchStatus.style.display = cfg.status ? '' : 'none';
      this.el.seriesTrack.textContent = '';

      if (cfg.pips) {
        for (const p of cfg.pips) {
          const d = document.createElement('span');
          d.className = 'series-pip ' + p;
          this.el.seriesTrack.appendChild(d);
        }
      }
      this.show('round');
    }

    applyFrame() {
      const panel = document.querySelector('[data-screen="round"] .panel');
      if (!panel) return;
      const id = this.game.settings.frame || 'none';
      const item = FRAMES.find(f => f.id === id);
      panel.classList.toggle('has-frame', id !== 'none');
      panel.style.borderColor = item && item.color ? item.color : '';
      panel.style.boxShadow = item && item.color
        ? '0 0 0 1px ' + item.color + '55, 0 24px 60px rgba(0,0,0,0.35)'
        : '';
    }

    setRematchStatus(text, cls) {
      this.el.rematchStatus.style.display = '';
      this.el.rematchStatus.textContent = text;
      this.el.rematchStatus.className = 'status-line' + (cls ? ' ' + cls : '');
    }

    setRematchDisabled(disabled, label) {
      this.el.btnRematch.disabled = !!disabled;
      if (label) this.el.btnRematch.textContent = label;
    }

    showMatch(cfg) {
      this.el.matchTitle.textContent = cfg.title;
      this.el.matchTitle.className = cfg.tone || '';
      this.el.matchSub.textContent = cfg.sub || '';
      this.el.matchScore.textContent = cfg.score;
      this.show('match');
    }

    showDisconnect(cfg) {
      this.el.discTitle.textContent = cfg.title || 'Соперник отключился';
      this.el.discSub.textContent = cfg.sub || '';
      this.el.discTimer.textContent = cfg.timer != null ? cfg.timer : '10';
      this.el.discTimer.parentElement.style.display = cfg.timer != null ? '' : 'none';
      this.show('disconnect');
    }

    /* ---------------------- лидерборд -------------------------- */

    setLeaderboardTab(tab) {
      const lb = this.game.lb;
      lb.tab = tab;
      $$('.tab', this.el.lbTabs).forEach(btn => {
        btn.classList.toggle('is-active', btn.dataset.tab === tab);
      });
      this.renderLeaderboard();
    }

    renderLeaderboard() {
      const lb = this.game.lb;
      const content = this.el.lbContent;
      content.textContent = '';

      if (lb.tab === 'solo') {
        const list = lb.topSolo(10);
        if (!list.length) {
          content.appendChild(this.emptyBlock('Пока пусто. Сыграй тренировку — рекорд появится здесь.'));
        } else {
          const ul = document.createElement('ul');
          ul.className = 'lb-list';
          list.forEach((e, i) => {
            ul.appendChild(this.lbRow(
              i + 1,
              e.score + ' очков',
              formatDate(e.at) + ' · ' + (SPECIES_NAMES[e.species] || 'Ара'),
              '★',
              e.id
            ));
          });
          content.appendChild(ul);
        }
      } else if (lb.tab === 'duels') {
        const list = lb.topDuels(10);
        if (!list.length) {
          content.appendChild(this.emptyBlock('Дуэлей ещё не было. Создай комнату и позови друга.'));
        } else {
          const ul = document.createElement('ul');
          ul.className = 'lb-list';
          list.forEach((e, i) => {
            const res = e.draw ? 'ничья' : e.win ? 'победа' : 'поражение';
            ul.appendChild(this.lbRow(
              i + 1,
              e.myScore + ' : ' + e.oppScore + ' · ' + res,
              MODE_NAMES[e.mode] || 'Дуэль',
              e.win ? 'W' : e.draw ? 'D' : 'L',
              e.id
            ));
          });
          content.appendChild(ul);
        }
      } else if (lb.tab === 'global') {
        const cloud = this.game.cloud;
        const status = document.createElement('div');
        status.className = 'global-status' + (cloud.online ? '' : ' bad');
        if (cloud.online) {
          const active = cloud.allScores().filter(e => e.score > 0 || e.wins > 0).length;
          status.textContent = 'Общая таблица подключена. Игроков: ' + active + '. Обновляется автоматически.';
        } else if (cloud.state === 'connecting') {
          status.textContent = 'Подключаюсь к общему рейтингу…';
        } else {
          status.textContent = 'Общий рейтинг недоступен. Локальные рекорды сохраняются.';
        }
        content.appendChild(status);

        if (!cloud.online) {
          const retry = document.createElement('button');
          retry.type = 'button';
          retry.className = 'small ghost-btn';
          retry.style.margin = '0 0 10px';
          retry.textContent = 'Переподключить';
          retry.addEventListener('click', () => {
            cloud.reconnect();
            cloud.fbPull(true);
            this.renderLeaderboard();
          });
          content.appendChild(retry);
        }

        const boards = [
          ['Топ по очкам', cloud.topScores(10), e => e.score + ' очков'],
          ['Топ по победам', cloud.topWins(10), e => e.wins + ' побед']
        ];
        for (const [title, list, valueOf] of boards) {
          const h = document.createElement('div');
          h.className = 'global-section';
          h.textContent = title;
          content.appendChild(h);
          if (!list.length) {
            content.appendChild(this.emptyBlock('Пока пусто. Сыграй — и появишься в таблице.'));
            continue;
          }
          const ul = document.createElement('ul');
          ul.className = 'lb-list';
          list.forEach((e, i) => {
            const row = this.lbRow(
              i + 1,
              (e.label || e.name) + (e.id === cloud.pid ? ' (ты)' : ''),
              formatDate(e.at),
              valueOf(e),
              e.id
            );
            if (e.id === cloud.pid) row.classList.add('is-me');
            ul.appendChild(row);
          });
          content.appendChild(ul);
        }
        const today = todayUTC();
        const dailyList = cloud.topDaily(today, 10);
        const dh = document.createElement('div');
        dh.className = 'global-section';
        dh.textContent = 'Вызов дня · ' + today + ' UTC';
        content.appendChild(dh);
        if (!dailyList.length) {
          content.appendChild(this.emptyBlock('Сегодня вызов дня ещё никто не прошёл. Будь первым.'));
        } else {
          const ul = document.createElement('ul');
          ul.className = 'lb-list';
          dailyList.forEach((e, i) => {
            const row = this.lbRow(
              i + 1,
              (e.label || e.name) + (e.id === cloud.pid ? ' (ты)' : ''),
              formatDate(e.at),
              e.daily.s + ' очков',
              e.id + ':daily'
            );
            if (e.id === cloud.pid) row.classList.add('is-me');
            ul.appendChild(row);
          });
          content.appendChild(ul);
        }

        const weekly = cloud.topWeekly(10);
        const wh = document.createElement('div');
        wh.className = 'global-section';
        wh.textContent = 'Неделя · активные за 7 дней';
        content.appendChild(wh);
        if (!weekly.length) {
          content.appendChild(this.emptyBlock('На этой неделе ещё нет активных игроков.'));
        } else {
          const ul = document.createElement('ul');
          ul.className = 'lb-list';
          weekly.forEach((e, i) => {
            const row = this.lbRow(
              i + 1,
              (e.label || e.name) + (e.id === cloud.pid ? ' (ты)' : ''),
              formatDate(e.at),
              e.score + ' очков',
              e.id + ':week'
            );
            if (e.id === cloud.pid) row.classList.add('is-me');
            ul.appendChild(row);
          });
          content.appendChild(ul);
        }

        const pct = cloud.percentile(lb.soloBest);
        const myWeek = lb.data.week && lb.data.week.key === weekKey(Date.now()) ? lb.data.week.best : 0;
        if (pct || myWeek) {
          const p = document.createElement('p');
          p.className = 'week-note';
          const parts = [];
          if (myWeek) parts.push('Твоя неделя: ' + myWeek + ' очков');
          if (pct) parts.push('рекорд выше, чем у ' + pct.pct + '% игроков (из ' + pct.total + ')');
          p.textContent = parts.join(' · ');
          content.appendChild(p);
        }

        const note = document.createElement('p');
        note.className = 'fineprint';
        note.textContent = 'Публичный канал без античита: запись может отправить любой игрок.';
        content.appendChild(note);
      } else if (lb.tab === 'streaks') {
        const list = lb.topStreaks(10);
        if (!list.length) {
          content.appendChild(this.emptyBlock('Серий побед пока нет. Выиграй два раунда подряд.'));
        } else {
          const ul = document.createElement('ul');
          ul.className = 'lb-list';
          list.forEach((e, i) => {
            ul.appendChild(this.lbRow(
              i + 1,
              e.len + ' побед подряд',
              formatDate(e.at) + ' · ' + (MODE_NAMES[e.mode] || 'Дуэль'),
              '×' + e.len,
              e.id
            ));
          });
          content.appendChild(ul);
        }
      } else {
        const list = lb.history(10);
        if (!list.length) {
          content.appendChild(this.emptyBlock('История матчей пока пуста.'));
        } else {
          const ul = document.createElement('ul');
          ul.className = 'lb-list';
          list.forEach((e, i) => {
            const res = e.draw ? 'Ничья' : e.win ? 'Победа' : 'Поражение';
            ul.appendChild(this.lbRow(
              i + 1,
              res + ' · ' + e.myScore + ' : ' + e.oppScore,
              formatDate(e.at) + ' · ' + (MODE_NAMES[e.mode] || 'Дуэль'),
              '',
              e.id
            ));
          });
          content.appendChild(ul);
        }
      }

      const s = lb.data.session;
      this.el.sessionStats.textContent = '';
      const pills = [
        ['Забегов', s.soloRuns],
        ['Дуэлей', s.duels],
        ['Побед', s.wins],
        ['Лучший счёт', s.best],
        ['Серия', s.bestStreak]
      ];
      for (const [label, value] of pills) {
        const d = document.createElement('span');
        d.className = 'stat-pill';
        d.textContent = label + ': ';
        const b = document.createElement('b');
        b.textContent = value;
        d.appendChild(b);
        this.el.sessionStats.appendChild(d);
      }
    }

    lbRow(rank, title, sub, value, id) {
      const li = document.createElement('li');
      const cls = ['lb-row'];
      if (rank === 1) cls.push('top1');
      if (rank === 2) cls.push('top2');
      if (rank === 3) cls.push('top3');
      if (id && id === this.game.lb.newId) cls.push('is-new');
      li.className = cls.join(' ');

      const r = document.createElement('span');
      r.className = 'lb-rank';
      r.textContent = '#' + rank;

      const main = document.createElement('span');
      main.className = 'lb-main';
      const b = document.createElement('b');
      b.textContent = title;
      const small = document.createElement('small');
      small.textContent = sub || '';
      main.appendChild(b);
      if (sub) main.appendChild(small);

      const val = document.createElement('span');
      val.className = 'lb-value';
      val.textContent = value || '';

      li.appendChild(r);
      li.appendChild(main);
      li.appendChild(val);
      return li;
    }

    emptyBlock(text) {
      const d = document.createElement('div');
      d.className = 'lb-empty';
      d.textContent = text;
      return d;
    }

    showClearConfirm(visible) {
      this.el.lbConfirm.hidden = !visible;
    }

    /* ---------------------- настройки -------------------------- */

    syncSettings() {
      const s = this.game.settings;
      $$('#set-theme button').forEach(b => {
        b.classList.toggle('is-active', b.dataset.themeValue === s.theme);
      });
      $$('#set-sound button').forEach(b => {
        b.classList.toggle('is-active', (b.dataset.soundValue === 'off') === !!s.muted);
      });
      $$('#set-species button').forEach(b => {
        const sp = b.dataset.species;
        const need = SKIN_UNLOCK[sp] || 0;
        const locked = !skinUnlocked(sp, this.game.lb.soloBest);
        b.classList.toggle('is-active', sp === s.species);
        b.classList.toggle('is-locked', locked);
        b.dataset.need = locked ? need + ' очк.' : '';
        b.title = locked ? `Откроется на ${need} очках` : (SPECIES_NAMES[sp] || sp);
      });
      $$('#set-haptics button').forEach(b => {
        b.classList.toggle('is-active', (b.dataset.hapticsValue === 'on') !== (s.haptics === false));
      });
      this.renderCosmetic('trail', TRAILS, this.el.setTrail, s.trail);
      this.renderCosmetic('frame', FRAMES, this.el.setFrame, s.frame);
      this.el.setName.value = s.name || '';
      if (this.el.setTurnUrl) this.el.setTurnUrl.value = s.turnUrl || '';
      if (this.el.setTurnUser) this.el.setTurnUser.value = s.turnUser || '';
      if (this.el.setTurnPass) this.el.setTurnPass.value = s.turnPass || '';
      this.renderDailyCard();
    }

    renderCosmetic(kind, list, container, selected) {
      if (!container) return;
      container.textContent = '';
      for (const item of list) {
        const owned = this.game.lb.ownsCosmetic(kind, item.id);
        const b = document.createElement('button');
        b.type = 'button';
        b.dataset.cosmetic = item.id;
        b.className = 'cosmetic-btn' + (selected === item.id ? ' is-active' : '') + (owned ? '' : ' is-locked');
        const sw = document.createElement('i');
        sw.className = 'swatch ' + kind + '-' + item.id;
        b.appendChild(sw);
        const nm = document.createElement('span');
        nm.textContent = item.name;
        b.appendChild(nm);
        if (!owned) {
          const price = document.createElement('small');
          price.className = 'cosmetic-price';
          price.textContent = item.price + ' перьев';
          b.appendChild(price);
        }
        container.appendChild(b);
      }
    }
  }

  /* =========================== игра ============================== */

  const STATE = {
    MENU: 'menu',
    LOBBY: 'lobby',
    COUNTDOWN: 'countdown',
    PLAY: 'play',
    ROUND: 'round',
    MATCH: 'match',
    DISCONNECT: 'disconnect'
  };

  class Game {
    constructor() {
      this.canvas = $('#game');
      // На слабых телефонах уменьшаем цену каждого кадра: меньше пикселей
      // для отрисовки и меньше частиц, без изменения физики игры.
      const cores = navigator.hardwareConcurrency || 4;
      const memory = navigator.deviceMemory || 4;
      // Мобильные GPU часто слабее, чем подсказывают hardwareConcurrency/deviceMemory.
      // Снижаем только стоимость кадра (DPR/декор/частицы), но оставляем рендер 60 FPS.
      const isAndroid = /Android/i.test(navigator.userAgent);
      const mobileDevice = isAndroid || /iPhone|iPad|iPod/i.test(navigator.userAgent);
      // Android GPU'lar arasında büyük fark var; daha düşük iç çözünürlük
      // çizim yükünü azaltır, CSS boyutu ve oyun fiziği değişmez.
      this.lowPower = mobileDevice && (cores <= 8 || memory <= 6);
      this.mediumPower = mobileDevice && !this.lowPower;
      this.maxDpr = isAndroid
        ? (this.lowPower ? 0.82 : 1.0)
        : (this.lowPower ? 1.0 : (this.mediumPower ? 1.25 : 1.5));
      this.renderInterval = 1000 / 60;
      this.lastRender = 0;
      this.ctx = this.canvas.getContext('2d', { alpha: false, desynchronized: true });
      this.skyCache = null;
      this.skyCacheKey = '';
      this.vignetteCache = null;
      this.glowCache = null;
      this.settings = Object.assign({}, DEFAULT_SETTINGS, loadJSON(SETTINGS_KEY, {}));

      this.audio = new AudioManager(this.settings);
      this.lb = new Leaderboard();
      this.net = new NetworkManager();
      this.net.game = this;
      this.net.settings = this.settings;
      this.cloud = new CloudService(this);
      this.lobby = new LobbyService(this);
      this.net.gameName = this.settings.name || 'Попугай';
      this.net.gameSpecies = this.settings.species;
      this.ui = new UIManager(this);

      this.particles = new Particles(this.settings.effects === false ? 0 : (this.lowPower ? 28 : (this.mediumPower ? 90 : 160)));
      this.history = new SimHistory(760);

      this.state = STATE.MENU;
      this.mode = 'solo';
      this.netMode = 'last';
      this.seriesTarget = 1;
      this.seriesNeed = 1;
      this.series = { me: 0, peer: 0, draws: 0 };
      this.seriesId = '';
      this.round = 0;
      this.isHost = true;
      this.wantNewMatch = false;

      this.me = new Parrot(this.settings.species);
      this.pipeField = new PipeField(hashString('menu'));
      this.peerVis = { y: 300, d: 0, alive: 1, rot: 0, wing: 0 };
      this.peerVisScore = 0;
      this.peerAliveVisual = true;

      this.myDeath = null;
      this.peerDeath = null;
      this.resolveAt = 0;
      this.roundApplied = false;
      this.readyMe = false;
      this.readyPeer = false;

      this.tick = 0;
      this.acc = 0;
      this.elapsed = 0;
      this.time = 0;
      this.menuScroll = 0;
      this.lastFrame = 0;
      this.hudAcc = 0;

      this.roundStartMs = 0;
      this.dayFactor = 0;
      this.targetNight = 0;
      this.shake = 0;
      this.flash = 0;

      // Отклик: короткая заморозка кадра и замедление после смерти,
      // плавный zoom-punch на очки и всплывающие числа.
      this.hitStop = 0;
      this.slowUntil = 0;
      this.slowScale = 1;
      this.zoomPunch = 0;
      this.finishAt = 0;
      this.floaters = [];
      this.trailAcc = 0;
      this.birdSmoothRot = 0;
      this.biomeIndex = -1;
      this.recordDistance = 0;
      this.recordBeaten = false;
      this.weekStart = weekStartMs();
      this.ambient = { leaves: [], fireflies: [], flock: [] };
      this.ambientReady = false;
      this.hazeKey = '';
      this.hazeCache = null;
      this.fireflySprite = null;

      this.rollbackCount = 0;
      this.rollbackFlash = 0;
      this.disconnectTicker = null;
      this.discLeft = 0;
      this.scale = 1;
      this.dpr = 1;

      this.logoPhase = 0;
      this.lastHudPing = 0;
      this.frameBound = ts => this.frame(ts);
      this.raf = 0;
      this.installPrompt = null;

      this.stars = [];
      this.makeStars();
    }

    /* ------------------------- запуск -------------------------- */

    boot(joinRoom, source, mqttConnect) {
      this.net.attach(joinRoom, source);
      this.net.gameBest = this.lb.soloBest;
      this.net.gameWins = this.lb.data.session.wins;
      this.net.onStatus(s => this.onNetStatus(s));
      this.net.onPeerJoin(p => this.onPeerJoined(p));
      this.net.onPeerHello(p => this.onPeerHello(p));
      this.net.onPeerState(s => this.onPeerStatePacket(s));
      this.net.onPeerEvent(ev => this.onPeerEvent(ev));
      this.net.onPeerLost(r => this.onPeerLost(r));
      this.net.onPeerRestored(() => this.onPeerRestored());
      this.net.onReconnectFailed(() => this.onReconnectFailed());
      this.net.handlers.toast = t => this.ui.toast(t);

      this.cloud.init(mqttConnect);
      this.cloud.onChange(() => this.onCloudChange());
      this.lobby.init(joinRoom);

      this.applyTheme();
      this.ui.syncSettings();
      this.ui.show('menu');
      this.ui.renderDailyCard();
      this.bindUI();
      this.setupInstall();
      this.updateDailyLabel();
      this.resize();

      if (this.net.available) {
        this.ui.setNetStatus('Сетевой модуль готов — играй по коду комнаты', 'ok');
      } else {
        this.ui.setNetStatus('Сеть недоступна: CDN не загрузился. Доступна тренировка.', 'bad');
      }

      this.drawLogo();
      this.lastFrame = performance.now();
      this.raf = requestAnimationFrame(this.frameBound);

      const unlock = () => {
        this.audio.ensure();
        this.audio.startMusic();
        window.removeEventListener('pointerdown', unlock);
        window.removeEventListener('keydown', unlock);
      };
      window.addEventListener('pointerdown', unlock, { passive: true });
      window.addEventListener('keydown', unlock);
    }

    /* ----------------------- привязки UI ----------------------- */

    bindUI() {
      const on = (sel, ev, fn) => {
        const el = $(sel);
        if (el) el.addEventListener(ev, fn);
      };

      on('#btn-solo', 'click', () => this.startSolo(false));
      on('#btn-daily', 'click', () => this.startSolo(true));
      on('#btn-online', 'click', () => this.openLobby());
      on('#btn-quick', 'click', () => this.quickMatch());
      on('#btn-leaderboard', 'click', () => this.openLeaderboard());
      on('#btn-settings', 'click', () => this.openSettings());
      on('#btn-help', 'click', () => {
        this.audio.ensure();
        this.ui.show('help');
      });
      on('#btn-help-back', 'click', () => this.ui.show('menu'));
      on('#btn-settings-back', 'click', () => {
        this.saveSettings();
        this.ui.show('menu');
      });

      on('#btn-lobby-back', 'click', () => this.quitToMenu());
      on('#btn-random', 'click', () => {
        const input = $('#room-code');
        input.value = NetworkManager.randomCode(6);
        this.audio.tone(600, 0.06, 'triangle', 0.08);
      });
      on('#btn-create', 'click', () => {
        const code = NetworkManager.randomCode(6);
        $('#room-code').value = code;
        this.doJoin(code);
      });
      on('#btn-join', 'click', () => {
        const code = NetworkManager.normalizeCode($('#room-code').value);
        if (code.length < 4) {
          this.ui.toast('Код комнаты — минимум 4 символа');
          return;
        }
        this.doJoin(code);
      });
      const input = $('#room-code');
      if (input) {
        input.addEventListener('input', () => {
          input.value = NetworkManager.normalizeCode(input.value);
        });
        input.addEventListener('keydown', e => {
          if (e.key === 'Enter') $('#btn-join').click();
        });
      }
      on('#btn-copy', 'click', () => {
        const code = this.net.roomCode || $('#lobby-code').textContent;
        this.copyText(code);
      });
      on('#btn-refresh-rooms', 'click', () => {
        const list = this.cloud.roomList();
        const total = list.length + (this.cloud.myRoom ? 1 : 0);
        this.ui.renderRooms(list, this.roomsState());
        this.ui.toast(total ? 'Комнат в списке: ' + total : 'Открытых комнат пока нет');
      });
      const roomList = $('#room-list');
      if (roomList) {
        roomList.addEventListener('click', e => {
          const row = e.target.closest('[data-room]');
          if (!row) return;
          const code = row.dataset.room;
          const inputEl = $('#room-code');
          if (inputEl) inputEl.value = code;
          this.doJoin(code);
        });
      }
      on('#btn-start', 'click', () => this.startMatch());

      on('#btn-quit', 'click', () => this.quitToMenu());
      on('#btn-rematch', 'click', () => this.rematch());
      on('#btn-round-menu', 'click', () => this.quitToMenu());
      on('#btn-match-again', 'click', () => this.newMatch());
      on('#btn-match-menu', 'click', () => this.quitToMenu());
      on('#btn-disc-wait', 'click', () => {
        this.net.extendRecovery(10000);
        this.discLeft = 10;
        this.startDisconnectTicker();
        this.ui.showDisconnect({
          title: 'Восстанавливаю связь',
          sub: 'Ждём соперника…',
          timer: this.discLeft
        });
      });
      on('#btn-disc-menu', 'click', () => this.quitToMenu());

      $$('#lb-tabs .tab').forEach(btn => {
        btn.addEventListener('click', () => this.ui.setLeaderboardTab(btn.dataset.tab));
      });
      on('#btn-lb-back', 'click', () => {
        this.ui.showClearConfirm(false);
        this.ui.show('menu');
      });
      on('#btn-lb-clear', 'click', () => this.ui.showClearConfirm(true));
      on('#btn-lb-cancel', 'click', () => this.ui.showClearConfirm(false));
      on('#btn-lb-confirm', 'click', () => {
        this.lb.clear();
        this.settings.trail = 'species';
        this.settings.frame = 'none';
        this.saveSettings();
        this.ui.syncSettings();
        this.ui.applyFrame();
        // Обнуляем и публичную запись, чтобы она исчезла из общего топа.
        this.cloud.publishScore(true);
        this.updateDailyLabel();
        this.ui.showClearConfirm(false);
        this.ui.renderLeaderboard();
        this.ui.toast('Рекорды удалены');
      });

      $$('#set-theme button').forEach(btn => {
        btn.addEventListener('click', () => {
          this.settings.theme = btn.dataset.themeValue;
          this.applyTheme();
          this.ui.syncSettings();
          this.saveSettings();
        });
      });
      $$('#set-sound button').forEach(btn => {
        btn.addEventListener('click', () => {
          this.settings.muted = btn.dataset.soundValue === 'off';
          this.audio.setMuted(this.settings.muted);
          this.ui.syncSettings();
          this.saveSettings();
        });
      });
      $$('#set-species button').forEach(btn => {
        btn.addEventListener('click', () => {
          const sp = btn.dataset.species;
          if (!skinUnlocked(sp, this.lb.soloBest)) {
            const need = SKIN_UNLOCK[sp] || 0;
            this.ui.toast(`Скин «${SPECIES_NAMES[sp]}» откроется на ${need} очках в тренировке`, 3200);
            return;
          }
          this.settings.species = sp;
          this.me.species = sp;
          this.net.gameSpecies = sp;
          this.ui.syncSettings();
          this.saveSettings();
          this.cloud.publishScore();
          this.audio.tone(700, 0.08, 'triangle', 0.07);
        });
      });
      $$('#set-haptics button').forEach(btn => {
        btn.addEventListener('click', () => {
          this.settings.haptics = btn.dataset.hapticsValue === 'on';
          this.saveSettings();
          this.ui.syncSettings();
          this.haptic(10);
        });
      });
      if (this.ui.el.setTurnUrl && this.ui.el.setTurnUser && this.ui.el.setTurnPass) {
        for (const inp of [this.ui.el.setTurnUrl, this.ui.el.setTurnUser, this.ui.el.setTurnPass]) {
          inp.addEventListener('input', () => {
            this.settings.turnUrl = this.ui.el.setTurnUrl.value.trim();
            this.settings.turnUser = this.ui.el.setTurnUser.value.trim();
            this.settings.turnPass = this.ui.el.setTurnPass.value;
            this.saveSettings();
          });
        }
      }
      on('#btn-turn-test', 'click', () => this.testTurn());
      for (const pair of [['#set-trail', 'trail'], ['#set-frame', 'frame']]) {
        const box = $(pair[0]);
        const kind = pair[1];
        if (!box) continue;
        box.addEventListener('click', e => {
          const btn = e.target.closest('[data-cosmetic]');
          if (!btn) return;
          const id = btn.dataset.cosmetic;
          const list = kind === 'trail' ? TRAILS : FRAMES;
          const item = list.find(x => x.id === id);
          if (!item) return;
          if (!this.lb.ownsCosmetic(kind, id)) {
            if (!this.lb.buyCosmetic(kind, id)) {
              this.ui.toast('Не хватает перьев: нужно ' + item.price, 2400);
              return;
            }
            this.ui.toast('Куплено: ' + item.name, 1800);
            this.audio.bonus(1);
          }
          if (kind === 'trail') this.settings.trail = id;
          else this.settings.frame = id;
          this.ui.syncSettings();
          this.ui.applyFrame();
          this.saveSettings();
          this.audio.tone(760, 0.07, 'triangle', 0.07);
        });
      }
      const nameInput = $('#set-name');
      if (nameInput) {
        nameInput.addEventListener('input', () => {
          this.settings.name = nameInput.value.trim().slice(0, 14);
          this.net.gameName = this.settings.name || 'Попугай';
          this.saveSettings();
          this.cloud.publishScore();
        });
      }

      $('#stage').addEventListener('pointerdown', e => this.onStagePointer(e), { passive: false });
      window.addEventListener('keydown', e => this.onKey(e));
      window.addEventListener('resize', () => this.resize());
      window.addEventListener('orientationchange', () => setTimeout(() => this.resize(), 120));
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden) {
          this.lastFrame = performance.now();
          this.resize();
        }
      });
    }

    setupInstall() {
      const btn = $('#btn-install');
      if (!btn) return;

      const standalone = window.matchMedia('(display-mode: standalone)').matches ||
        window.navigator.standalone === true;
      if (standalone) {
        btn.hidden = true;
        return;
      }

      const ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
      // Кнопку показываем на HTTPS/localhost — там установка вообще возможна,
      // даже если браузер ещё не прислал beforeinstallprompt.
      const installable = location.protocol === 'https:' ||
        location.hostname === 'localhost' ||
        location.hostname === '127.0.0.1';
      if (ios || installable) btn.hidden = false;

      if (window.__pfInstallPrompt) {
        this.installPrompt = window.__pfInstallPrompt;
        btn.hidden = false;
      }

      window.addEventListener('beforeinstallprompt', e => {
        e.preventDefault();
        this.installPrompt = e;
        btn.hidden = false;
      });

      window.addEventListener('appinstalled', () => {
        this.installPrompt = null;
        btn.hidden = true;
        this.ui.toast('Приложение установлено');
      });

      btn.addEventListener('click', async () => {
        this.audio.ensure();
        if (this.installPrompt) {
          const ev = this.installPrompt;
          this.installPrompt = null;
          try {
            ev.prompt();
            await ev.userChoice;
          } catch (err) {
            /* пользователь закрыл окно */
          }
          btn.hidden = true;
          return;
        }
        if (ios) {
          this.ui.toast('Safari: «Поделиться» → «На экран Домой»', 5200);
        } else if (!window.isSecureContext) {
          this.ui.toast('Установка доступна только по HTTPS', 4000);
        } else {
          this.ui.toast('Меню браузера → «Установить приложение»', 4500);
        }
      });
    }

    onStagePointer(e) {
      if (e.target.closest('button, input, label, .screen, .tab')) return;
      this.audio.ensure();
      if (this.state === STATE.PLAY) {
        e.preventDefault();
        this.flap();
      }
    }

    onKey(e) {
      if (e.repeat) return;
      const key = e.code;
      if (key === 'Space' || key === 'Enter' || key === 'NumpadEnter') {
        if (this.state === STATE.MATCH) {
          e.preventDefault();
          this.newMatch();
          return;
        }
        if (this.state === STATE.ROUND) {
          e.preventDefault();
          this.rematch();
          return;
        }
      }
      if (key === 'Space' || key === 'ArrowUp' || key === 'KeyW') {
        if (this.state === STATE.PLAY) {
          e.preventDefault();
          this.flap();
        }
      }
      if (key === 'Escape') {
        if (this.state === STATE.PLAY || this.state === STATE.ROUND || this.state === STATE.MATCH) {
          this.quitToMenu();
        }
      }
    }

    onMenuTap() {} // зарезервировано

    /* ---------------------- служебное -------------------------- */

    applyTheme() {
      document.documentElement.dataset.theme = this.settings.theme === 'light' ? 'light' : 'dark';
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.setAttribute('content', this.settings.theme === 'light' ? '#dff1ea' : '#07171a');
    }

    saveSettings() {
      saveJSON(SETTINGS_KEY, this.settings);
    }

    resize() {
      const rect = this.canvas.getBoundingClientRect();
      const dpr = Math.min(this.maxDpr || (this.lowPower ? 1 : 1.5), window.devicePixelRatio || 1);
      const w = Math.max(1, Math.round(rect.width * dpr));
      const h = Math.max(1, Math.round(rect.height * dpr));
      if (this.canvas.width !== w) this.canvas.width = w;
      if (this.canvas.height !== h) this.canvas.height = h;
      this.dpr = dpr;
      this.scale = h / VH;
      VW = Math.max(240, w / this.scale);
      BIRD_X = Math.round(clamp(VW * 0.22, 96, 300));
      this.birdX = BIRD_X;
      this.makeStars();
      this.skyCache = null;
      this.skyCacheKey = '';
      this.vignetteCache = null;
      this.ambientReady = false;
      this.hazeKey = '';
      this.drawLogo();
    }

    makeStars() {
      this.stars = [];
      const rnd = mulberry32(90210);
      for (let i = 0, count = this.lowPower ? 34 : 90; i < count; i++) {
        this.stars.push({
          x: rnd() * VW,
          y: rnd() * 430,
          r: 0.5 + rnd() * 1.5,
          p: rnd() * TAU
        });
      }
    }

    /* --------------------- палитры и биомы --------------------- */

    paletteState(pipes) {
      const per = 14;
      const pos = Math.max(0, pipes) / per;
      const idx = Math.floor(pos) % BIOMES.length;
      const next = (idx + 1) % BIOMES.length;
      const f = pos - Math.floor(pos);
      // Первые 10-11 труб биом держится, затем плавно перетекает в следующий.
      const k = clamp((f - 0.76) / 0.24, 0, 1);
      return { idx, next, k };
    }

    applyPalette(pipes) {
      const st = this.paletteState(pipes);
      const key = st.idx + ':' + Math.round(st.k * 12) + ':' + st.next;
      if (this.palCacheKey !== key) {
        this.palCacheKey = key;
        this.palCache = resolvePalette(BIOMES[st.idx].pal, BIOMES[st.next].pal, smooth(st.k));
        this.hazeKey = '';
      }
      activePal = this.palCache;
      return st;
    }

    /* ----------------------- декор сцены ----------------------- */

    makeAmbient() {
      const q = this.lowPower ? 0.45 : 1;
      const leaves = [];
      const leafCount = Math.round(9 * q) + 2;
      for (let i = 0; i < leafCount; i++) {
        leaves.push({
          x: Math.random() * VW,
          y: Math.random() * GROUND_Y,
          vx: rand(-26, -10),
          vy: rand(14, 34),
          rot: rand(0, TAU),
          vr: rand(-1.4, 1.4),
          size: rand(3.5, 7.5),
          wob: rand(0, TAU),
          front: Math.random() < 0.35
        });
      }
      const fireflies = [];
      const ffCount = Math.round(12 * q) + 3;
      for (let i = 0; i < ffCount; i++) {
        fireflies.push({
          x: Math.random() * VW,
          y: 180 + Math.random() * (GROUND_Y - 220),
          p: rand(0, TAU),
          r: rand(8, 26),
          s: rand(0.5, 1.3),
          size: rand(1.6, 3.4)
        });
      }
      const flock = [];
      for (let g = 0; g < (this.lowPower ? 1 : 2); g++) {
        flock.push({
          x: rand(0, VW),
          y: rand(44, 168),
          v: rand(10, 20),
          p: rand(0, TAU),
          n: 3 + ((Math.random() * 3) | 0)
        });
      }
      this.ambient = { leaves, fireflies, flock };
      this.ambientReady = true;
    }

    updateAmbient(dt) {
      if (!this.ambientReady) this.makeAmbient();
      const a = this.ambient;
      for (const l of a.leaves) {
        l.wob += dt * 1.7;
        l.x += (l.vx + Math.sin(l.wob) * 10) * dt;
        l.y += l.vy * dt;
        l.rot += l.vr * dt;
        if (l.y > GROUND_Y + 8) {
          l.y = rand(-50, -8);
          l.x = Math.random() * VW;
        }
        if (l.x < -24) {
          l.x = VW + 20;
          l.y = rand(-40, 120);
        }
      }
      for (const f of a.fireflies) f.p += dt * f.s;
      for (const g of a.flock) {
        g.x -= g.v * dt;
        if (g.x < -90) {
          g.x = VW + rand(20, 180);
          g.y = rand(60, 220);
          g.n = 3 + ((Math.random() * 3) | 0);
        }
      }
    }

    makeGlowSprite(size, inner, outer) {
      const c = document.createElement('canvas');
      c.width = c.height = size;
      const g = c.getContext('2d');
      const grad = g.createRadialGradient(size / 2, size / 2, 1, size / 2, size / 2, size / 2);
      grad.addColorStop(0, inner);
      grad.addColorStop(0.45, outer);
      grad.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = grad;
      g.fillRect(0, 0, size, size);
      return c;
    }

    drawAmbientSky(ctx, night, scroll) {
      if (!this.ambientReady) this.makeAmbient();

      // Лучи солнца: дешёвые аддитивные клинья, только днём.
      if (night < 0.7 && !this.lowPower) {
        const x = VW * 0.76 - ((scroll * 0.012) % 90);
        const y = 118 + Math.sin(this.time * 0.25) * 3;
        ctx.save();
        ctx.globalCompositeOperation = 'lighter';
        ctx.globalAlpha = (1 - night) * 0.06;
        ctx.fillStyle = '#ffe9a8';
        for (let i = 0; i < 3; i++) {
          const a = -0.95 + i * 0.44 + Math.sin(this.time * 0.3 + i) * 0.05;
          ctx.save();
          ctx.translate(x, y);
          ctx.rotate(a);
          ctx.beginPath();
          ctx.moveTo(0, 0);
          ctx.lineTo(300, -30);
          ctx.lineTo(300, 30);
          ctx.closePath();
          ctx.fill();
          ctx.restore();
        }
        ctx.restore();
      }

      // Далёкая стая — живая точка в небе, не влияет на геймплей.
      const a = this.ambient;
      ctx.save();
      ctx.strokeStyle = col('jungleDark', night, 0.38);
      ctx.lineWidth = 1.1;
      ctx.lineCap = 'round';
      for (const f of a.flock) {
        for (let i = 0; i < f.n; i++) {
          const bx = f.x + (i - f.n / 2) * 10;
          if (bx < -30 || bx > VW + 30) continue;
          const oy = Math.abs(i - f.n / 2) * 3.6 + Math.sin(this.time * 0.9 + f.p + i) * 1.6;
          const wing = Math.sin(this.time * 5 + f.p + i * 0.7) * 1.9;
          ctx.beginPath();
          ctx.moveTo(bx - 4, f.y + oy + wing);
          ctx.quadraticCurveTo(bx, f.y + oy - 1.5, bx + 4, f.y + oy + wing);
          ctx.stroke();
        }
      }
      ctx.restore();
    }

    drawLeaf(ctx, l, night) {
      ctx.save();
      ctx.translate(l.x, l.y);
      ctx.rotate(l.rot);
      ctx.fillStyle = col('leaf', night, 0.82);
      ctx.beginPath();
      ctx.moveTo(-l.size * 2.1, 0);
      ctx.quadraticCurveTo(0, -l.size * 1.05, l.size * 2.1, 0);
      ctx.quadraticCurveTo(0, l.size * 1.05, -l.size * 2.1, 0);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = col('leafFront', night, 0.6);
      ctx.lineWidth = 0.7;
      ctx.beginPath();
      ctx.moveTo(-l.size * 1.8, 0);
      ctx.lineTo(l.size * 1.8, 0);
      ctx.stroke();
      ctx.restore();
    }

    drawAmbientFront(ctx, night) {
      if (!this.ambientReady) this.makeAmbient();
      const a = this.ambient;
      for (const l of a.leaves) {
        if (l.front) this.drawLeaf(ctx, l, night);
      }
      if (night < 0.12) return;
      if (!this.fireflySprite) {
        this.fireflySprite = this.makeGlowSprite(48, 'rgba(255,240,150,0.9)', 'rgba(255,214,80,0.28)');
      }
      ctx.save();
      for (const f of a.fireflies) {
        const x = f.x + Math.cos(f.p) * f.r;
        const y = f.y + Math.sin(f.p * 1.3) * f.r * 0.6;
        const tw = 0.35 + 0.65 * Math.abs(Math.sin(f.p * 1.7));
        const s = f.size * 8;
        ctx.globalAlpha = night * tw * 0.85;
        ctx.drawImage(this.fireflySprite, x - s / 2, y - s / 2, s, s);
        ctx.globalAlpha = night * tw;
        ctx.fillStyle = '#fff6c1';
        ctx.beginPath();
        ctx.arc(x, y, f.size * 0.5, 0, TAU);
        ctx.fill();
      }
      ctx.restore();
    }

    hazeSprite() {
      const key = this.palCacheKey + '|' + Math.round(this.dayFactor * 8);
      if (this.hazeKey === key && this.hazeCache) return this.hazeCache;
      const c = document.createElement('canvas');
      c.width = 8;
      c.height = 128;
      const g = c.getContext('2d');
      const grad = g.createLinearGradient(0, 0, 0, 128);
      grad.addColorStop(0, col('skyBot', this.dayFactor, 0));
      grad.addColorStop(0.5, col('skyBot', this.dayFactor, 0.32));
      grad.addColorStop(1, col('skyBot', this.dayFactor, 0));
      g.fillStyle = grad;
      g.fillRect(0, 0, 8, 128);
      this.hazeKey = key;
      this.hazeCache = c;
      return c;
    }

    drawHazeBand(ctx, y, h) {
      ctx.drawImage(this.hazeSprite(), 0, y, VW, h);
    }

    /* --------------------- всплывающие числа ------------------- */

    spawnFloater(text, x, y, color, big) {
      if (this.settings.effects === false) return;
      let fx = clamp(x, 56, VW - 56);
      let fy = clamp(y, 96, GROUND_Y - 28);
      // Разводим одновременные числа по вертикали, чтобы они не слипались
      // в одно пятно, когда птица держится на одной высоте.
      for (let i = 0; i < this.floaters.length; i++) {
        const o = this.floaters[i];
        if (Math.abs(o.x - fx) < 54 && Math.abs(o.y - fy) < 20) fy += 20;
      }
      fy = clamp(fy, 96, GROUND_Y - 28);
      this.floaters.push({
        text,
        x: fx,
        y: fy,
        vy: -48,
        life: big ? 1.15 : 0.85,
        maxLife: big ? 1.15 : 0.85,
        color: color || '#fff2b0',
        size: big ? 23 : 15
      });
      if (this.floaters.length > 6) this.floaters.shift();
    }

    updateFloaters(dt) {
      const arr = this.floaters;
      for (let i = arr.length - 1; i >= 0; i--) {
        const f = arr[i];
        f.life -= dt;
        f.y += f.vy * dt;
        f.vy *= 1 - Math.min(0.9, dt * 1.4);
        if (f.life <= 0) arr.splice(i, 1);
      }
    }

    drawFloaters(ctx) {
      if (!this.floaters.length) return;
      ctx.save();
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.lineJoin = 'round';
      for (const f of this.floaters) {
        const a = clamp(f.life / f.maxLife, 0, 1);
        ctx.globalAlpha = Math.min(1, a * 1.7);
        ctx.font = `800 ${f.size}px "Segoe UI", system-ui, sans-serif`;
        ctx.lineWidth = 4;
        ctx.strokeStyle = 'rgba(4,20,22,0.55)';
        ctx.strokeText(f.text, f.x, f.y);
        ctx.fillStyle = f.color;
        ctx.fillText(f.text, f.x, f.y);
      }
      ctx.restore();
    }

    /* ------------------------- навигация ----------------------- */

    openLobby() {
      this.audio.ensure();
      this.mode = 'online';
      this.state = STATE.LOBBY;
      this.ui.show('lobby');
      this.ui.hideLobbyWaiting();
      this.ui.hideLobbyPeer();
      if (!this.net.available) {
        this.ui.setLobbyStatus('Сетевой модуль не загрузился. Проверь интернет и обнови страницу.', 'bad');
      } else {
        this.ui.setLobbyStatus('Создай комнату или введи код соперника.');
      }
      const input = $('#room-code');
      if (input) input.value = '';
      this.ui.renderRooms(this.cloud.roomList(), this.roomsState());
      if (this.roomsTimer) clearInterval(this.roomsTimer);
      this.roomsTimer = setInterval(() => {
        if (this.ui.current === 'lobby') {
          this.ui.renderRooms(this.cloud.roomList(), this.roomsState());
        }
      }, 4000);
    }

    quickMatch() {
      this.openLobby();
      if (!this.net.available) return;
      const rooms = this.cloud.roomList().filter(r => r.code && r.code !== this.net.roomCode);
      if (rooms.length) {
        const room = rooms[0];
        const input = $('#room-code');
        if (input) input.value = room.code;
        this.ui.toast('Подключаюсь к комнате ' + room.code, 2200);
        this.doJoin(room.code);
      } else {
        const code = NetworkManager.randomCode(6);
        const input = $('#room-code');
        if (input) input.value = code;
        this.ui.toast('Свободных комнат нет — создаю свою', 2400);
        this.doJoin(code);
      }
    }

    openLeaderboard() {
      this.audio.ensure();
      this.ui.show('leaderboard');
      this.ui.showClearConfirm(false);
      this.ui.setLeaderboardTab(this.lb.tab || 'solo');
      this.cloud.fbPull(true);
    }

    openSettings() {
      this.audio.ensure();
      this.ui.show('settings');
      this.ui.syncSettings();
    }

    returnToMenu() {
      this.cloud.clearRoom();
      if (this.lobbyTimer) {
        clearTimeout(this.lobbyTimer);
        this.lobbyTimer = null;
      }
      if (this.roomsTimer) {
        clearInterval(this.roomsTimer);
        this.roomsTimer = null;
      }
      this.state = STATE.MENU;
      this.mode = 'solo';
      this.readyMe = false;
      this.readyPeer = false;
      this.myDeath = null;
      this.peerDeath = null;
      this.resolveAt = 0;
      this.stopDisconnectTicker();
      this.ui.showHud(false);
      this.ui.hideCountdown();
      this.ui.hideBanner();
      this.ui.show('menu');
      this.updateDailyLabel();
      this.ui.renderDailyCard();
      this.particles.reset();
      this.me.reset(0);
      this.pipeField = new PipeField(hashString('menu-' + (Math.random() * 1e9)));
      this.menuScroll = 0;
      this.hitStop = 0;
      this.slowUntil = 0;
      this.slowScale = 1;
      this.zoomPunch = 0;
      this.finishAt = 0;
      this.floaters.length = 0;
      this.trailAcc = 0;
      this.birdSmoothRot = 0;
      this.biomeIndex = -1;
      this.recordDistance = 0;
      this.recordBeaten = false;
      this.dayFactor = 0;
      this.targetNight = 0;
    }

    quitToMenu() {
      if (this.net.peer) this.net.sendEvent('LEAVE', {});
      this.cloud.clearRoom();
      this.net.leave();
      this.returnToMenu();
      this.ui.toast('Выход в меню');
    }

    copyText(text) {
      const showOk = () => this.ui.toast('Код скопирован: ' + text);
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(showOk).catch(() => this.fallbackCopy(text, showOk));
      } else {
        this.fallbackCopy(text, showOk);
      }
    }

    fallbackCopy(text, done) {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        done();
      } catch (err) {
        this.ui.toast('Не удалось скопировать. Код: ' + text);
      }
    }

    /* --------------------------- лобби ------------------------- */

    async doJoin(code) {
      if (!this.net.available) {
        this.ui.toast('Сеть недоступна. Открой игру по HTTPS.');
        return;
      }
      this.mode = 'online';
      const checked = $('input[name="netmode"]:checked');
      this.netMode = checked ? checked.value : 'last';
      this.seriesTarget = MODE_TARGETS[this.netMode] || 1;
      this.seriesNeed = Math.max(1, Math.ceil(this.seriesTarget / 2));

      this.ui.showLobbyWaiting(code);
      this.ui.hideLobbyPeer();
      this.ui.setLobbyStatus('Подключаюсь к сигнальной сети…');

      try {
        await this.net.connect(code);
        this.ui.setLobbyStatus('Комната создана. Ждём соперника…', 'ok');
        // Комната появляется в общем списке, пока в ней нет соперника.
        this.cloud.announceRoom({
          code,
          name: this.settings.name || 'Хост',
          mode: this.netMode
        });
        // Немедленный анонс в глобальном Trystero-лобби.
        this.lobby.sendAll(true);
        if (this.lobbyTimer) clearTimeout(this.lobbyTimer);
        this.lobbyTimer = setTimeout(() => {
          if (this.state === STATE.LOBBY && !this.net.peer) {
            this.ui.setLobbyStatus('Комната уже в списке. Ждём соперника…', 'ok');
          }
        }, 12000);
      } catch (err) {
        this.ui.setLobbyStatus('Ошибка подключения: ' + (err && err.message ? err.message : 'неизвестно'), 'bad');
        this.cloud.clearRoom();
      }
    }

    startMatch() {
      if (!this.net.peer) return;
      if (!this.net.isHost()) return;
      this.seriesId = now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
      this.series = { me: 0, peer: 0, draws: 0 };
      this.seriesTarget = MODE_TARGETS[this.netMode] || 1;
      this.seriesNeed = Math.max(1, Math.ceil(this.seriesTarget / 2));
      this.round = 0;
      this.wantNewMatch = false;
      this.startOnlineRound(1, true);
    }

    startOnlineRound(n, resetSeries) {
      if (!this.net.peer) return;
      if (resetSeries) this.series = { me: 0, peer: 0, draws: 0 };

      const seed = hashString(this.net.roomCode + '|' + this.seriesId + '|' + n) >>> 0;
      const startAt = now() + 3000;
      const offsets = this.netMode === 'sync' ? { host: 0, guest: 78 } : { host: 0, guest: 0 };
      const payload = {
        round: n,
        seed,
        mode: this.netMode,
        startAt,
        seriesTarget: this.seriesTarget,
        offsets,
        resetSeries: !!resetSeries
      };
      this.net.sendEvent('START', payload);
      this.beginRound(payload, true);
    }

    beginRound(payload, hostSide) {
      this.mode = 'online';
      this.round = payload.round | 0 || 1;
      this.netMode = payload.mode || this.netMode;
      this.seriesTarget = payload.seriesTarget || MODE_TARGETS[this.netMode] || 1;
      this.seriesNeed = Math.max(1, Math.ceil(this.seriesTarget / 2));
      if (payload.resetSeries) this.series = { me: 0, peer: 0, draws: 0 };

      this.pipeField = new PipeField(payload.seed >>> 0);
      this.me.species = this.settings.species;
      const offs = payload.offsets || { host: 0, guest: 0 };
      this.me.reset(hostSide ? offs.host || 0 : offs.guest || 0);

      this.peerVis = {
        y: 300,
        d: hostSide ? offs.guest || 0 : offs.host || 0,
        alive: 1,
        rot: 0,
        wing: 0
      };
      this.peerVisScore = 0;
      this.peerAliveVisual = true;
      this.lastPeerScore = 0;
      this.net.peerSamples.length = 0;
      this.net.lastSeqSeen = -1;

      this.myDeath = null;
      this.peerDeath = null;
      this.resolveAt = 0;
      this.roundApplied = false;
      this.readyMe = false;
      this.readyPeer = false;
      this.tick = 0;
      this.acc = 0;
      this.elapsed = 0;
      this.particles.reset();
      this.dayFactor = 0;
      this.targetNight = 0;
      this.hitStop = 0;
      this.slowUntil = 0;
      this.slowScale = 1;
      this.zoomPunch = 0;
      this.finishAt = 0;
      this.floaters.length = 0;
      this.trailAcc = 0;
      this.birdSmoothRot = 0;
      this.biomeIndex = -1;
      this.recordDistance = 0;
      this.recordBeaten = false;

      let startLocal = hostSide ? payload.startAt : this.net.toLocal(payload.startAt);
      if (!hostSide && !this.net.clockReady()) startLocal = now() + 3000;
      this.roundStartMs = clamp(startLocal, now() + 900, now() + 12000);

      this.state = STATE.COUNTDOWN;
      this.ui.show(null);
      this.ui.showHud(true);
      this.ui.hideCountdown();
      this.ui.setCountdown(3, 'приготовься');
      this.ui.showHint('Тап или пробел — взмах');
      this.audio.ensure();
    }

    startSolo(daily) {
      const isDaily = daily === true;
      this.audio.ensure();
      this.audio.startMusic();
      this.mode = isDaily ? 'daily' : 'solo';
      this.dailyDate = todayUTC();
      this.round = 1;
      this.seriesId = '';
      this.myDeath = null;
      this.peerDeath = null;
      this.resolveAt = 0;
      this.roundApplied = false;

      // Вызов дня: одинаковый seed для всех игроков (UTC-дата).
      this.pipeField = new PipeField(isDaily
        ? hashString('daily|' + this.dailyDate)
        : (Math.random() * 4294967295) >>> 0);
      this.me.species = this.settings.species;
      this.me.reset(0);
      this.particles.reset();
      this.history.clear();
      this.tick = 0;
      this.acc = 0;
      this.elapsed = 0;
      this.dayFactor = 0;
      this.targetNight = 0;
      this.shake = 0;
      this.hitStop = 0;
      this.slowUntil = 0;
      this.slowScale = 1;
      this.zoomPunch = 0;
      this.finishAt = 0;
      this.floaters.length = 0;
      this.trailAcc = 0;
      this.birdSmoothRot = 0;
      this.biomeIndex = -1;
      this.recordDistance = isDaily
        ? (this.lb.data.dailyDistance[this.dailyDate] || 0)
        : (this.lb.data.bestDistance || 0);
      this.recordBeaten = false;
      this.weekStart = weekStartMs();

      this.state = STATE.COUNTDOWN;
      this.roundStartMs = now() + 650;
      this.ui.show(null);
      this.ui.showHud(true);
      this.ui.setCountdown(2, isDaily ? 'вызов дня' : 'тренировка');
      this.ui.showHint('Тап или пробел — взмах');
      this.audio.ensure();
    }

    /* ------------------------- раунд --------------------------- */

    updateCountdown() {
      const left = this.roundStartMs - now();
      if (left <= 0) {
        this.state = STATE.PLAY;
        this.ui.hideCountdown();
        this.ui.showBanner('Взмах!', 900);
        this.audio.tone(660, 0.16, 'triangle', 0.14, 990);
        this.acc = 0;
        this.lastFrame = performance.now();
        return;
      }
      const num = Math.ceil(left / 1000);
      this.ui.setCountdown(num, left < 900 ? 'полетели' : 'приготовься');
    }

    flap() {
      if (this.state !== STATE.PLAY) return;
      if (!this.me.alive) return;
      if (this.me.flap()) {
        this.audio.flap();
        const s = SPECIES[this.me.species] || SPECIES.ara;
        this.particles.flap(BIRD_X, this.me.y, s.wingAccent);
      }
    }

    trailStyle() {
      const id = this.settings.trail || 'species';
      if (id === 'rainbow') {
        return { color: 'hsl(' + ((this.time * 70) % 360).toFixed(0) + ',92%,66%)', kind: 'spark' };
      }
      if (id !== 'species') {
        const item = TRAILS.find(t => t.id === id);
        if (item) return { color: item.color || '#ffd166', kind: item.kind || 'spark' };
      }
      const sk = SPECIES[this.me.species] || SPECIES.ara;
      return { color: sk.wingAccent, kind: 'spark' };
    }

    haptic(ms) {
      if (this.settings.haptics === false) return;
      if (!navigator.vibrate) return;
      try {
        navigator.vibrate(ms);
      } catch (err) {
        /* вибрация не критична */
      }
    }

    async testTurn() {
      const status = this.ui.el.turnTestStatus;
      const setStatus = (text, tone) => {
        if (!status) return;
        status.textContent = text;
        status.dataset.tone = tone || '';
      };
      if (typeof RTCPeerConnection === 'undefined') {
        setStatus('Браузер не поддерживает WebRTC.', 'bad');
        return;
      }
      const turn = buildTurnConfig(this.settings);
      const servers = [...STUN_SERVERS, ...(turn || [])];
      setStatus('Проверяю ICE-кандидатов…');
      let pc = null;
      try {
        pc = new RTCPeerConnection({ iceServers: servers });
        const candidates = [];
        pc.addEventListener('icecandidate', e => {
          if (e.candidate) candidates.push(e.candidate.candidate || '');
        });
        const gathered = new Promise(resolve => {
          const timer = setTimeout(resolve, 7000);
          pc.addEventListener('icegatheringstatechange', () => {
            if (pc.iceGatheringState === 'complete') {
              clearTimeout(timer);
              resolve();
            }
          });
          if (pc.iceGatheringState === 'complete') {
            clearTimeout(timer);
            resolve();
          }
        });
        pc.createDataChannel('turn-test');
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        await gathered;

        const relay = candidates.filter(c => / typ relay/.test(c));
        const srflx = candidates.filter(c => / typ srflx/.test(c));
        if (relay.length) {
          setStatus('TURN работает: найден relay-кандидат.', 'good');
          this.ui.toast('TURN работает');
        } else if (turn) {
          setStatus('TURN не ответил. Проверьте URL, логин и пароль.', 'bad');
        } else if (srflx.length) {
          setStatus('STUN работает. Для строгого NAT добавьте TURN.', 'warn');
        } else {
          setStatus('Кандидаты не найдены. Проверьте сеть и URL TURN.', 'bad');
        }
      } catch (err) {
        setStatus('Ошибка проверки: ' + (err && err.message ? err.message : err), 'bad');
      } finally {
        if (pc) {
          try {
            pc.close();
          } catch (err) {
            /* ignore */
          }
        }
      }
    }

    die(cause) {
      if (!this.me.alive) return;
      this.me.alive = false;
      // Во время отката смерть уже случилась раньше — сохраняем её исходное
      // время и не рассылаем событие повторно.
      this.me.deadAt = this.rollingBack && this.myDeath ? this.myDeath.at : now();
      this.myDeath = { at: this.me.deadAt, score: this.me.score };
      if (this.rollingBack) return;

      this.audio.crash();
      this.haptic(30);
      this.shake = 1;
      this.flash = 0.7;
      this.hitStop = 0.07;
      this.slowUntil = now() + 380;
      this.zoomPunch = 0.9;
      const s = SPECIES[this.me.species] || SPECIES.ara;
      this.particles.crash(BIRD_X, this.me.y, s.body);

      if (this.mode === 'solo' || this.mode === 'daily') {
        // Даём кадру «выдохнуть», но не задерживаем цикл: результат
        // можно закрыть клавишей и сразу начать новый забег.
        this.finishAt = now() + 420;
        return;
      }
      if (!this.peerDeath) this.ui.showBanner('Соперник ещё летит…', 1600);

      this.net.sendEvent('DEATH', {
        round: this.round,
        at: this.me.deadAt,
        score: this.me.score,
        dist: Math.round(this.me.distance),
        cause: cause || 'pipe'
      });
      this.checkRoundEnd();
    }

    finishSolo() {
      const isDaily = this.mode === 'daily';
      const date = this.dailyDate || todayUTC();
      const prevSoloBest = this.lb.soloBest;
      const runScore = this.me.score;
      const runDistance = Math.round(this.me.distance);
      const stats = {
        pipes: this.me.pipes,
        score: runScore,
        fruits: this.me.fruits,
        rings: this.me.rings,
        near: this.me.nearMisses,
        distance: Math.round(this.me.distance / 10)
      };
      let bestBefore;
      let best;
      let record;

      if (isDaily) {
        bestBefore = this.lb.dailyBest(date);
        record = runScore > bestBefore && runScore > 0;
        this.lb.addDaily(date, runScore);
        best = this.lb.dailyBest(date);
        const cur = this.lb.data.dailyDistance[date] || 0;
        if (runDistance > cur) this.lb.data.dailyDistance[date] = runDistance;
        const keys = Object.keys(this.lb.data.dailyDistance).sort();
        while (keys.length > 14) delete this.lb.data.dailyDistance[keys.shift()];
        this.lb.save();
        this.lb.touchDaily(date);
      } else {
        bestBefore = this.lb.soloBest;
        record = runScore > bestBefore && runScore > 0;
        this.lb.addSolo(runScore, this.me.species);
        best = this.lb.soloBest;
        if (runDistance > (this.lb.data.bestDistance || 0)) {
          this.lb.data.bestDistance = runDistance;
          this.lb.save();
        }
      }
      this.lb.bumpWeek(runScore);

      // Перья: награда за забег, кольца и пролёты впритирку.
      const earned = Math.floor(runScore / 2) + this.me.rings * 2 + this.me.nearMisses;
      this.lb.addFeathers(earned);
      const missionRes = this.lb.addMissionProgress(stats, date);

      this.cloud.publishScore();
      if (this.net.peer) {
        this.net.sendEvent('PROFILE', {
          bs: this.lb.soloBest,
          w: this.lb.data.session.wins
        });
      }

      // Открытие скинов по личному рекорду.
      const soloNow = this.lb.soloBest;
      const newly = SPECIES_ORDER.filter(sp => {
        const need = SKIN_UNLOCK[sp] || 0;
        return need > prevSoloBest && need <= soloNow;
      });
      this.ui.syncSettings();

      const messages = [];
      if (newly.length) messages.push('Открыт скин: ' + newly.map(sp => SPECIES_NAMES[sp]).join(', '));
      if (missionRes.completed.length) {
        messages.push('Задание дня: ' + missionLabel(missionRes.completed[0]) + ' +' + (MISSION_REWARD * missionRes.completed.length));
      }
      if (missionRes.bonus) messages.push('Все задания дня: +10 перьев');
      if (messages.length) this.ui.toast(messages.join(' · '), 4200);
      if (missionRes.completed.length || missionRes.bonus) this.haptic(20);

      const medal = medalFor(runScore);
      const next = nextSkin(soloNow);
      const goal = next
        ? {
          label: 'До скина «' + next.name + '»',
          value: (next.need - soloNow) + ' ' + plural(next.need - soloNow, ['очко', 'очка', 'очков']),
          pct: clamp((soloNow - next.prev) / Math.max(1, next.need - next.prev), 0, 1)
        }
        : null;

      const featherText = earned ? ' · +' + earned + ' ' + plural(earned, ['перо', 'пера', 'перьев']) : '';
      let sub;
      if (isDaily) {
        sub = record
          ? 'Сегодняшний рекорд обновлён' + featherText
          : 'До рекорда дня ' + (best - runScore) + ' · лучший ' + best;
      } else {
        sub = record
          ? 'Рекорд обновлён: ' + best + ' очков' + featherText
          : 'До рекорда ' + (best - runScore) + ' ' + plural(best - runScore, ['очко', 'очка', 'очков']) + ' · лучший ' + best;
      }

      this.state = STATE.ROUND;
      if (record) this.audio.win();
      else this.audio.lose();

      this.ui.showHud(false);
      this.ui.showRound({
        kicker: isDaily ? 'Вызов дня · ' + date + ' UTC' : 'Тренировка',
        title: record
          ? (isDaily ? 'Новый рекорд дня!' : 'Новый рекорд!')
          : (isDaily ? 'Вызов дня пройден' : 'Полёт окончен'),
        tone: record ? 'win' : '',
        sub,
        me: runScore,
        opp: record ? bestBefore : best,
        oppLabel: isDaily ? 'Сегодня' : 'Рекорд',
        rematchLabel: 'Ещё раз',
        status: (isDaily ? 'Серия: ' + this.lb.effectiveStreak() + ' ' + plural(this.lb.effectiveStreak(), ['день', 'дня', 'дней']) : this.lb.data.session.soloRuns + '-й забег') + featherText + ' · Space — сразу',
        pips: null,
        medal,
        goal
      });
      this.ui.renderDailyCard();
      this.updateDailyLabel();
    }    updateDailyLabel() {
      const el = $('#daily-sub');
      if (!el) return;
      const best = this.lb.dailyBest(todayUTC());
      el.textContent = best > 0
        ? 'сегодня: ' + best + ' очков · общий seed'
        : 'общий seed для всех · попробуй';
    }

    checkRoundEnd() {
      if (this.mode !== 'online') return;
      if (this.roundApplied) return;
      if (!this.myDeath || !this.peerDeath) return;
      if (this.resolveAt) return;
      // Хосту нужно чуть меньше времени: он рассылает RESULT. Гость ждёт
      // чуть дольше, чтобы принять решение хоста, но не зависнуть без него.
      const wait = this.net.isHost() ? 380 : 1400;
      this.resolveAt = now() + wait;
      this.ui.showBanner('Считаем результат…', 1200);
    }

    resolveRound() {
      this.resolveAt = 0;
      if (this.roundApplied) return;
      const a = this.myDeath;
      const b = this.peerDeath;
      if (!a || !b) return;

      const diff = Math.abs(a.at - b.at);
      let winner;
      if (diff < 50) winner = 'draw';
      else winner = a.at > b.at ? 'me' : 'peer';

      if (this.net.isHost()) {
        // Победитель передаётся в абсолютных терминах (host/guest/draw),
        // иначе каждый клиент прочитает «me» как свою победу.
        const absolute = winner === 'me' ? 'host' : winner === 'peer' ? 'guest' : 'draw';
        this.net.sendEvent('RESULT', {
          round: this.round,
          winner: absolute,
          tMe: a.at,
          tPeer: b.at,
          diff: Math.round(diff)
        });
      }
      this.applyRoundResult(winner, diff);
    }

    applyRoundResult(winner, diff) {
      if (this.roundApplied) return;
      this.roundApplied = true;

      this.state = STATE.ROUND;
      this.ui.showHud(false);

      if (winner === 'me') this.series.me++;
      else if (winner === 'peer') this.series.peer++;
      else this.series.draws++;

      this.lb.addDuel({
        win: winner === 'me',
        draw: winner === 'draw',
        myScore: this.me.score,
        oppScore: this.peerVisScore,
        mode: this.netMode
      });
      this.cloud.publishScore();
      if (this.net.peer) {
        this.net.sendEvent('PROFILE', {
          bs: this.lb.soloBest,
          w: this.lb.data.session.wins
        });
      }

      if (winner === 'me') this.audio.win();
      else if (winner === 'peer') this.audio.lose();
      else this.audio.point();

      const seriesOver = this.seriesNeed > 1 &&
        (this.series.me >= this.seriesNeed || this.series.peer >= this.seriesNeed);

      if (seriesOver) {
        this.showMatchScreen();
        return;
      }

      const titles = { me: 'Победа', peer: 'Поражение', draw: 'Ничья' };
      const tones = { me: 'win', peer: 'lose', draw: 'draw' };
      const subs = {
        me: 'Ты продержался дольше' + (diff ? ' на ' + Math.round(diff) + ' мс' : ''),
        peer: 'Соперник продержался дольше' + (diff ? ' на ' + Math.round(diff) + ' мс' : ''),
        draw: 'Разница меньше 50 мс — честная ничья'
      };

      const pips = [];
      for (let i = 0; i < this.seriesNeed; i++) pips.push(i < this.series.me ? 'me' : '');
      for (let i = 0; i < this.seriesNeed; i++) pips.push(i < this.series.peer ? 'peer' : '');

      this.ui.showRound({
        kicker: 'Раунд ' + this.round + ' · ' + (MODE_NAMES[this.netMode] || ''),
        title: titles[winner],
        tone: tones[winner],
        sub: subs[winner],
        me: this.me.score,
        opp: this.peerVisScore,
        oppLabel: (this.net.peer && this.net.peer.name) || 'Соперник',
        rematchLabel: 'Реванш',
        status: 'Нажми «Реванш», когда будешь готов',
        pips
      });
    }

    showMatchScreen() {
      this.state = STATE.MATCH;
      this.ui.showHud(false);
      const won = this.series.me > this.series.peer;
      if (won) this.audio.win();
      else this.audio.lose();

      this.ui.showMatch({
        title: won ? 'Серия твоя' : 'Серия за соперником',
        tone: won ? 'win' : 'lose',
        sub: (MODE_NAMES[this.netMode] || '') + ' · ' + (won ? 'красивая победа' : 'реванш?'),
        score: this.series.me + ' : ' + this.series.peer
      });
    }

    rematch() {
      if (this.mode === 'solo' || this.mode === 'daily') {
        this.startSolo(this.mode === 'daily');
        return;
      }
      if (this.readyMe) return;
      this.readyMe = true;
      this.ui.setRematchDisabled(true, 'Ждём соперника…');
      this.ui.setRematchStatus('Ты готов. Ждём соперника…', 'ok');
      this.net.sendEvent('READY', { round: this.round, matchOver: this.state === STATE.MATCH });
      this.maybeStartRematch();
    }

    newMatch() {
      if (this.mode === 'solo' || this.mode === 'daily') {
        this.startSolo(this.mode === 'daily');
        return;
      }
      this.wantNewMatch = true;
      this.rematch();
    }

    maybeStartRematch() {
      if (!this.net.isHost()) return;
      if (!this.readyMe || !this.readyPeer) return;
      if (!this.net.peer) return;
      const reset = this.wantNewMatch;
      this.wantNewMatch = false;
      this.readyMe = false;
      this.readyPeer = false;
      if (reset) {
        this.seriesId = now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
      }
      this.startOnlineRound((this.round || 1) + 1, reset);
    }

    /* ---------------------- сетевые события -------------------- */

    // Комнаты приходят и из MQTT, и из глобального лобби — список живой,
    // если работает хотя бы один канал.
    roomsState() {
      if (this.cloud.state === 'on') return 'on';
      if (this.lobby && this.lobby.state === 'on') return 'on';
      if (this.cloud.state === 'connecting') return 'connecting';
      return 'off';
    }

    onCloudChange() {
      if (this.ui.current === 'lobby') {
        this.ui.renderRooms(this.cloud.roomList(), this.roomsState());
      }
      if (this.ui.current === 'leaderboard' && this.lb.tab === 'global') {
        this.ui.renderLeaderboard();
      }
    }

    onLobbyPeers(count) {
      this.lobbyPeers = count;
      this.ui.setOnlineCount(count);
      if (this.ui.current === 'lobby') {
        this.ui.renderRooms(this.cloud.roomList(), this.roomsState());
      }
    }

    onNetStatus(status) {
      if (status === 'waiting') {
        if (this.state === STATE.LOBBY) this.ui.setLobbyStatus('Комната готова. Ждём соперника…', 'ok');
      }
      if (status === 'error') {
        if (this.state === STATE.LOBBY) this.ui.setLobbyStatus('Не удалось войти в комнату.', 'bad');
      }
    }

    onPeerJoined(peer) {
      this.isHost = this.net.isHost();
      if (this.lobbyTimer) {
        clearTimeout(this.lobbyTimer);
        this.lobbyTimer = null;
      }
      // В комнате уже двое — убираем её из списка открытых.
      this.cloud.clearRoom();
      this.ui.showLobbyPeer(peer, this.isHost);
      if (this.state === STATE.LOBBY) {
        this.ui.setLobbyStatus('Соперник подключён. ' + (this.isHost ? 'Можно начинать.' : 'Ждём старта от хоста.'), 'ok');
      }
      this.ui.toast('Соперник подключился');
      this.audio.tone(880, 0.16, 'triangle', 0.12);
    }

    onPeerHello(peer) {
      if (peer && peer.name) this.ui.showLobbyPeer(peer, this.net.isHost());
      this.isHost = this.net.isHost();
      if (peer) this.cloud.addPeerProfile(peer);
    }

    onPeerStatePacket(sample, raw) {
      // Пакеты прошлого раунда не должны просачиваться в новый.
      if (this.mode === 'online' && raw && raw.r !== this.round) return;
      this.peerVisScore = sample.sc;
      this.peerAliveVisual = !!sample.a;
      if (this.mode !== 'online') return;
      if (this.state !== STATE.PLAY && this.state !== STATE.ROUND && this.state !== STATE.MATCH) return;

      if (this.lastPeerScore == null) this.lastPeerScore = sample.sc;
      if (sample.sc !== this.lastPeerScore) {
        if (this.state === STATE.PLAY) {
          this.ui.bump('opp');
          this.audio.tone(520, 0.05, 'triangle', 0.05);
        }
        this.lastPeerScore = sample.sc;
      }
    }

    onPeerEvent(ev) {
      if (!ev || !ev.type) return;

      if (ev.type === 'LEAVE') {
        this.ui.toast('Соперник вышел из матча');
        this.quitToMenu();
        return;
      }

      if (ev.type === 'START') {
        if (this.mode !== 'online') return;
        this.isHost = this.net.isHost();
        if (!this.isHost) this.beginRound(ev, false);
        return;
      }

      if (ev.type === 'DEATH') {
        if (ev.round !== this.round) return;
        const localAt = this.net.toLocal(ev.at);
        this.peerDeath = { at: localAt, score: ev.score | 0, raw: ev.at };
        this.peerVisScore = ev.score | 0;
        this.peerAliveVisual = false;
        this.applyLateEvent(localAt);
        this.checkRoundEnd();
        return;
      }

      if (ev.type === 'RESULT') {
        if (ev.round !== this.round) return;
        if (this.roundApplied) return;
        if (this.net.isHost()) return;
        let w = ev.winner;
        if (w === 'host') w = 'peer';
        else if (w === 'guest') w = 'me';
        this.applyRoundResult(w, ev.diff || 0);
        return;
      }

      if (ev.type === 'PROFILE') {
        if (this.net.peer) {
          this.net.peer.bestScore = Math.max(0, Number(ev.bs) || 0);
          this.net.peer.wins = Math.max(0, Number(ev.w) || 0);
          this.cloud.addPeerProfile(this.net.peer);
        }
        return;
      }

      if (ev.type === 'READY') {
        this.readyPeer = true;
        if (ev.matchOver) this.wantNewMatch = true;
        if (this.state === STATE.ROUND || this.state === STATE.MATCH) {
          this.ui.setRematchStatus('Соперник готов. Ждём тебя…', 'ok');
        }
        this.maybeStartRematch();
        return;
      }
    }

    // Rollback: приходит поздний пакет о смерти соперника. Откатываем
    // локальную симуляцию к моменту события и переигрываем её до текущего
    // тика — так мы детерминированно понимаем, был ли я ещё жив в тот
    // момент. Плюс это сбрасывает возможные визуальные «прыжки».
    applyLateEvent(localTime) {
      if (this.mode !== 'online' || !this.roundStartMs) return;
      const evtTick = Math.round((localTime - this.roundStartMs) / STEP_MS);
      if (!isFinite(evtTick) || evtTick <= 0) return;
      if (this.tick - evtTick < 4) return;
      if (!this.history.size) return;

      const ok = this.rollbackTo(evtTick);
      if (ok) {
        this.rollbackCount++;
        this.rollbackFlash = 1.2;
      }
    }

    rollbackTo(evtTick) {
      const rec = this.history.find(evtTick);
      if (!rec) return false;
      const liveTick = this.tick;
      if (liveTick <= rec.tick) return false;

      this.rollingBack = true;
      this.me.restore(rec);
      this.tick = rec.tick;
      this.history.clear();

      let guard = 0;
      while (this.tick < liveTick && guard++ < 1200) {
        this.tick++;
        this.me.step(FIXED_DT);
        if (this.me.alive) {
          this.checkProgress();
          this.checkCollisions();
        }
        this.history.push(this.me.snapshot(this.tick));
      }
      this.rollingBack = false;
      return true;
    }

    onPeerLost(reason) {
      if (this.state === STATE.MENU || this.state === STATE.LOBBY) {
        this.ui.setLobbyStatus('Соперник отключился. Ждём восстановления…', 'bad');
        this.ui.hideLobbyPeer();
        return;
      }
      if (this.state === STATE.DISCONNECT) return;

      this.state = STATE.DISCONNECT;
      this.discLeft = 10;
      this.ui.showHud(false);
      this.ui.hideCountdown();
      this.ui.showDisconnect({
        title: 'Соперник отключился',
        sub: 'Пробую восстановить соединение…',
        timer: this.discLeft
      });
      this.startDisconnectTicker();
    }

    startDisconnectTicker() {
      this.stopDisconnectTicker();
      this.disconnectTicker = setInterval(() => {
        this.discLeft = Math.max(0, this.discLeft - 1);
        if (this.state === STATE.DISCONNECT) {
          const title = this.discLeft > 0 ? 'Соперник отключился' : 'Соединение не восстановлено';
          const sub = this.discLeft > 0
            ? 'Пробую восстановить соединение…'
            : 'Можно подождать ещё или выйти в меню.';
          this.ui.showDisconnect({ title, sub, timer: this.discLeft });
        }
        if (this.discLeft <= 0) this.stopDisconnectTicker();
      }, 1000);
    }

    stopDisconnectTicker() {
      if (this.disconnectTicker) clearInterval(this.disconnectTicker);
      this.disconnectTicker = null;
    }

    onReconnectFailed() {
      if (this.state !== STATE.DISCONNECT) return;
      this.stopDisconnectTicker();
      this.ui.showDisconnect({
        title: 'Соединение не восстановлено',
        sub: 'Соперник не вернулся за 10 секунд. Можно подождать ещё.',
        timer: null
      });
    }

    onPeerRestored() {
      this.stopDisconnectTicker();
      this.ui.toast('Соединение восстановлено');
      if (this.state !== STATE.DISCONNECT) {
        if (this.state === STATE.LOBBY) this.ui.setLobbyStatus('Соперник снова на связи', 'ok');
        return;
      }
      this.state = STATE.ROUND;
      this.roundApplied = false;
      this.myDeath = null;
      this.peerDeath = null;
      this.resolveAt = 0;
      this.readyMe = false;
      this.readyPeer = false;
      this.ui.showHud(false);
      this.ui.showRound({
        kicker: 'Связь восстановлена',
        title: 'Раунд переиграем',
        tone: 'draw',
        sub: 'Соединение прервалось — начнём заново, без потери счёта серии.',
        me: this.series.me,
        opp: this.series.peer,
        oppLabel: 'Серия',
        rematchLabel: 'Продолжить',
        status: 'Нажми «Продолжить», когда будешь готов',
        pips: null
      });
    }

    /* ------------------------- главный цикл -------------------- */

    frame(ts) {
      const dt = Math.min(0.1, Math.max(0, (ts - this.lastFrame) / 1000));
      this.lastFrame = ts;

      // Hit-stop: кадр замирает на 70 мс после удара. Симуляция и сеть
      // при этом не сдвигаются — замирает только отрисовка.
      if (this.hitStop > 0) {
        this.hitStop = Math.max(0, this.hitStop - dt);
        if (!document.hidden && (ts - this.lastRender >= this.renderInterval || !this.lastRender)) {
          this.render();
          this.lastRender = ts;
        }
        this.raf = requestAnimationFrame(this.frameBound);
        return;
      }

      this.update(dt);
      // На маломощных устройствах ограничиваем только частоту отрисовки.
      // Игровая логика и фиксированная физика продолжают обновляться каждый RAF.
      if (!document.hidden && (ts - this.lastRender >= this.renderInterval || !this.lastRender)) {
        this.render();
        this.lastRender = ts;
      }
      this.raf = requestAnimationFrame(this.frameBound);
    }

    update(dt) {
      // Замедление после смерти: плавно возвращается к нормальной скорости.
      const slowLeft = this.slowUntil - now();
      const slow = slowLeft > 0
        ? lerp(0.3, 1, smooth(clamp(1 - slowLeft / 380, 0, 1)))
        : 1;
      this.slowScale = slow;
      const vdt = dt * slow;

      this.time += vdt;
      this.shake = Math.max(0, this.shake - dt * 2.4);
      this.flash = Math.max(0, this.flash - dt * 1.8);
      this.rollbackFlash = Math.max(0, this.rollbackFlash - dt);
      this.zoomPunch = Math.max(0, this.zoomPunch - dt * 5.5);
      this.birdSmoothRot += (this.me.rot - this.birdSmoothRot) * Math.min(1, vdt * 9);

      if (this.state === STATE.MENU || this.state === STATE.LOBBY) {
        this.menuScroll += dt * (this.state === STATE.MENU ? 42 : 22);
      }

      if (this.state === STATE.PLAY || this.state === STATE.COUNTDOWN) {
        const target = Math.floor(this.me.score / 20) % 2 === 1 ? 1 : 0;
        this.targetNight = target;
      }
      this.dayFactor += (this.targetNight - this.dayFactor) * Math.min(1, dt * 1.5);

      // Частицы — чисто визуальные: не тратим CPU на их симуляцию,
      // пока вкладка скрыта. Физика и сетевое состояние продолжают обновляться.
      if (!document.hidden) {
        this.particles.update(vdt);
        this.updateFloaters(vdt);
        this.updateAmbient(vdt);
      }
      this.updatePeerView(dt);

      if (this.state === STATE.PLAY && this.me.alive && this.settings.effects !== false) {
        this.trailAcc += vdt;
        if (this.trailAcc > 0.085 && Math.abs(this.me.vy) > 90) {
          this.trailAcc = 0;
          const style = this.trailStyle();
          this.particles.trail(BIRD_X - 16, this.me.y + 3, style.color, style.kind);
        }
      }

      if (this.state === STATE.COUNTDOWN) this.updateCountdown();

      if (this.state === STATE.PLAY) {
        this.acc += vdt;
        let guard = 0;
        while (this.acc >= FIXED_DT && guard++ < 10) {
          this.acc -= FIXED_DT;
          this.fixedStep();
        }
      } else if (this.state === STATE.ROUND || this.state === STATE.MATCH) {
        if (!this.me.alive) this.me.step(Math.min(vdt, 0.05));
      }

      // Линия личного рекорда: пересечение даёт отдельный всплеск.
      if (this.state === STATE.PLAY && this.me.alive && !this.recordBeaten &&
          this.recordDistance > 0 && this.me.distance >= this.recordDistance && !this.rollingBack) {
        this.recordBeaten = true;
        if (this.mode === 'daily') {
          const d = Math.round(this.me.distance);
          if (d > (this.lb.data.dailyDistance[this.dailyDate] || 0)) {
            this.lb.data.dailyDistance[this.dailyDate] = d;
            this.lb.save();
          }
        } else if (this.me.distance > (this.lb.data.bestDistance || 0)) {
          this.lb.data.bestDistance = Math.round(this.me.distance);
          this.lb.save();
        }
        this.ui.showBanner('Рекорд побит!', 1500);
        this.audio.win();
        this.haptic(25);
        this.particles.sparkle(BIRD_X + 18, this.me.y, '#ffe45e');
        this.particles.sparkle(BIRD_X + 6, this.me.y - 10, '#fff2a6');
        this.spawnFloater('рекорд!', BIRD_X + 26, this.me.y - 42, '#ffe45e', true);
        this.zoomPunch = Math.min(1.4, this.zoomPunch + 0.7);
      }

      // Результат показываем после короткой анимации падения.
      if (this.finishAt) {
        if (this.state === STATE.PLAY && now() >= this.finishAt) {
          this.finishAt = 0;
          if (this.mode === 'solo' || this.mode === 'daily') this.finishSolo();
        } else if (this.state !== STATE.PLAY) {
          this.finishAt = 0;
        }
      }

      if (this.resolveAt && now() >= this.resolveAt) this.resolveRound();

      this.hudAcc += dt;
      if (this.hudAcc > 0.1) {
        this.hudAcc = 0;
        if (this.state === STATE.PLAY || this.state === STATE.COUNTDOWN || this.state === STATE.ROUND) {
          this.ui.updateHud();
        }
      }
    }

    speedForPipes(pipes) {
      // Плавный разгон только в соло и дейли: в дуэли скорость общая
      // и постоянная, чтобы игроки не получали разный темп.
      if (this.mode === 'online') return SPEED;
      const step = Math.floor(Math.max(0, pipes) / 10);
      return SPEED * (1 + Math.min(0.18, step * 0.02));
    }

    fixedStep() {
      this.tick++;
      this.elapsed += FIXED_DT;
      this.me.step(FIXED_DT, this.speedForPipes(this.me.pipes));

      if (this.me.alive) {
        this.checkProgress();
        this.checkCollisions();
      }

      this.history.push(this.me.snapshot(this.tick));

      if (this.mode === 'online' && this.tick % 6 === 0) this.sendStateNow();
      this.checkRoundEnd();
    }

    checkProgress() {
      const silent = !!this.rollingBack;

      // Счёт по дистанции — это stateless-формула, поэтому откат состояния
      // не может «начислить» очки дважды.
      // Труба i пройдена, когда её правый край ушёл левее птицы:
      // FIRST_PIPE + i * SPACING + PIPE_W < distance
      const passed = Math.max(
        0,
        Math.floor((this.me.distance - FIRST_PIPE - PIPE_W) / SPACING) + 1
      );
      if (passed > this.me.pipes) {
        const previous = this.me.pipes;
        const newMilestones = Math.floor(passed / 5) - Math.floor(previous / 5);
        this.me.pipes = passed;
        this.me.score += (passed - previous) + newMilestones;
        if (!silent) {
          this.audio.point();
          this.ui.bump('me');
          this.particles.sparkle(BIRD_X + 8, this.me.y - 8, '#ffe9a3');
          this.spawnFloater('+1', BIRD_X + 24, this.me.y - 24, '#ffe9a3');
          this.zoomPunch = Math.min(1, this.zoomPunch + 0.42);
          if (newMilestones > 0) {
            this.audio.bonus(2);
            this.ui.showBanner('Серия из 5 труб! Бонус +1', 950);
            this.zoomPunch = Math.min(1.3, this.zoomPunch + 0.5);
          }
        }

        // Пролёт впритирку: награда за риск и повод сыграть ещё раз.
        const pg = this.pipeField.get(passed - 1);
        const room = Math.min(this.me.y - pg.topHeight(), pg.bottomY() - this.me.y) - BIRD_R;
        if (room >= 0 && room <= 9) {
          this.me.score += 1;
          this.me.nearMisses++;
          if (!silent) {
            this.spawnFloater('+1 впритирку', BIRD_X + 16, this.me.y - 42, '#a8f0ff');
            this.particles.sparkle(BIRD_X + 8, this.me.y, '#9fe8ff');
            this.audio.bonus(1);
            this.haptic(8);
            this.zoomPunch = Math.min(1.2, this.zoomPunch + 0.45);
          }
        }
      }

      const rng = this.pipeField.range(this.me.distance);
      for (let i = rng.from; i <= rng.to; i++) {
        const p = this.pipeField.get(i);

        // Точное прохождение через золотое кольцо приносит бонусные очки.
        // Отрицательный ключ хранит прохождение кольца в snapshot Set.
        const ringKey = -(i + 1);
        if (p.ring && !this.me.collected.has(ringKey)) {
          const ringDx = p.x + PIPE_W / 2 - this.me.distance;
          if (ringDx <= this.speedForPipes(this.me.pipes) * FIXED_DT + 8 && ringDx >= -8) {
            this.me.collected.add(ringKey);
            if (Math.abs(this.me.y - p.ringY) <= 25) {
              this.me.ringStreak++;
              this.me.rings++;
              const reward = 5 + Math.min(10, (this.me.ringStreak - 1) * 2);
              this.me.score += reward;
              if (!silent) {
                this.audio.bonus(2);
                this.haptic(12);
                const combo = this.me.ringStreak > 1 ? ` · КОМБО x${this.me.ringStreak}` : '';
                this.ui.showBanner(`ИДЕАЛЬНЫЙ ПРОЛЁТ! +${reward}${combo}`, 1050);
                this.particles.sparkle(BIRD_X, this.me.y, '#ffe45e');
                this.particles.sparkle(BIRD_X - 10, this.me.y - 8, '#fff2a6');
                this.spawnFloater('+' + reward, BIRD_X + 8, this.me.y - 30, '#ffe45e', true);
                this.zoomPunch = Math.min(1.4, this.zoomPunch + 0.8);
              }
            } else {
              this.me.ringStreak = 0;
              if (!silent) this.ui.showBanner('Кольцо упущено — серия сброшена', 650);
            }
          }
        }

        if (!p.fruit || this.me.collected.has(i)) continue;
        const dx = p.x + PIPE_W / 2 - this.me.distance;
        const dy = p.fy - this.me.y;
        if (dx * dx + dy * dy > 34 * 34) continue;

        this.me.collected.add(i);
        this.me.fruits++;
        if (!silent) {
          this.ui.bump('me');
          this.particles.sparkle(BIRD_X + dx, this.me.y + dy, '#ffd166');
        }

        if (p.fruit === 2) {
          this.me.score += 3;
          if (!silent) {
            this.audio.bonus(2);
            this.ui.showBanner('Манго +3', 700);
            this.spawnFloater('+3', BIRD_X + 16, this.me.y - 30, '#ff9f1c');
            this.zoomPunch = Math.min(1.2, this.zoomPunch + 0.55);
          }
        } else if (p.fruit === 3) {
          this.me.score += 1;
          this.me.invUntil = this.elapsed + 3;
          if (!silent) {
            this.audio.star();
            this.ui.showBanner('Неуязвимость 3 с', 1000);
            this.spawnFloater('неуязвим', BIRD_X + 10, this.me.y - 32, '#8fe8ff', true);
            this.zoomPunch = Math.min(1.3, this.zoomPunch + 0.65);
          }
        } else {
          this.me.score += 1;
          if (!silent) {
            this.audio.bonus(1);
            this.spawnFloater('+1', BIRD_X + 16, this.me.y - 28, '#ffd166');
            this.zoomPunch = Math.min(1, this.zoomPunch + 0.4);
          }
        }
      }
    }

    checkCollisions() {
      if (this.me.y + BIRD_R >= GROUND_Y) {
        this.me.y = GROUND_Y - BIRD_R;
        this.die('ground');
        return;
      }
      if (this.me.y < BIRD_R + 2) {
        this.me.y = BIRD_R + 2;
        if (this.me.vy < 0) this.me.vy = 0;
      }
      if (this.elapsed < this.me.invUntil) return;
      const hit = this.pipeField.hitTest(this.me.distance, this.me.y);
      if (hit) this.die('pipe');
    }

    sendStateNow() {
      if (this.mode !== 'online' || !this.net.peer) return;
      this.net.sendState({
        r: this.round,
        y: Math.round(this.me.y * 100) / 100,
        v: Math.round(this.me.vy),
        d: Math.round(this.me.distance * 100) / 100,
        sc: this.me.score,
        a: this.me.alive ? 1 : 0,
        i: this.elapsed < this.me.invUntil ? 1 : 0
      });
    }

    updatePeerView(dt) {
      if (this.mode !== 'online') return;
      const samples = this.net.peerSamples;
      if (!samples.length) {
        this.peerVis.wing += dt * 10;
        return;
      }

      // Смотрим в прошлое на interpDelay(): так у нас всегда есть два
      // снапшота вокруг целевого времени, даже если пакеты шли неровно.
      const delay = this.net.interpDelay();
      const target = now() - delay;
      let a = null;
      let b = null;
      for (let i = samples.length - 1; i >= 0; i--) {
        if (samples[i].at <= target) {
          a = samples[i];
          b = samples[i + 1] || null;
          break;
        }
      }
      if (!a) {
        a = samples[0];
        b = samples[1] || samples[0];
      }
      if (!a) return;
      if (!b) b = a;

      const span = b.at - a.at;
      const t = span > 0 ? clamp((target - a.at) / span, 0, 1) : 1;
      this.peerVis.y = lerp(a.y, b.y, t);
      this.peerVis.d = lerp(a.d, b.d, t);
      this.peerVis.alive = b.a;
      if (b.a) {
        this.peerVis.wing += dt * 15;
        this.peerVis.rot += (clamp((b.v || 0) / 900, -0.55, 1.15) - this.peerVis.rot) * Math.min(1, dt * 12);
      } else {
        this.peerVis.rot += dt * 2.6;
      }
    }

    peerX() {
      if (this.mode !== 'online') return BIRD_X + 26;
      const rel = this.peerVis.d - this.me.distance;
      if (this.netMode === 'sync') return BIRD_X + rel;
      return BIRD_X + 26 + clamp(rel, -26, 26);
    }

    drawLogo() {
      const c = $('#logo-canvas');
      if (!c) return;
      const ctx = c.getContext('2d');
      const dpr = Math.min(this.maxDpr || (this.lowPower ? 1 : 1.5), window.devicePixelRatio || 1);
      if (c.width !== 180 * dpr) {
        c.width = 180 * dpr;
        c.height = 120 * dpr;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, 180, 120);
      const t = this.time || 0;
      drawParrot(ctx, 92, 64, Math.sin(t * 1.4) * 0.06, this.settings.species, t * 6, {
        scale: 1.9,
        wingAmp: 0.42 + Math.abs(Math.sin(t * 3.2)) * 0.35
      });
    }

    /* ========================= отрисовка ======================= */

    render() {
      const ctx = this.ctx;
      ctx.setTransform(this.scale, 0, 0, this.scale, 0, 0);
      const inMenu = this.state === STATE.MENU || this.state === STATE.LOBBY;
      const scroll = inMenu ? this.menuScroll : this.me.distance;
      const night = this.dayFactor;

      // Палитра биома зависит от числа пройденных труб. В меню она
      // медленно перебирает биомы, чтобы фон не был статичной картинкой.
      const biome = this.applyPalette(inMenu ? Math.floor(this.menuScroll / 26) : this.me.pipes);
      if (!inMenu && this.state === STATE.PLAY && this.me.alive && !this.rollingBack) {
        if (this.biomeIndex >= 0 && biome.idx !== this.biomeIndex) {
          this.ui.showBanner('Биом · ' + BIOMES[biome.idx].name, 1200);
        }
        this.biomeIndex = biome.idx;
      }

      ctx.save();
      // Мягкий zoom-punch на очко: кадр «дышит» вместе с попаданием.
      if (this.zoomPunch > 0.001) {
        const z = 1 + this.zoomPunch * 0.011;
        const cx = BIRD_X;
        const cy = clamp(this.me.y, 0, GROUND_Y);
        ctx.translate(cx, cy);
        ctx.scale(z, z);
        ctx.translate(-cx, -cy);
      }
      if (this.shake > 0.001) {
        const s = this.shake * 7;
        ctx.translate(rand(-s, s), rand(-s, s));
      }

      this.drawSky(ctx, night);
      this.drawClouds(ctx, scroll, night);
      this.drawStars(ctx, night);
      this.drawSunMoon(ctx, night, scroll);
      this.drawAmbientSky(ctx, night, scroll);
      this.drawRidge(ctx, scroll * 0.045, 0.045, 486, 96, 'mountainFar', night, 130);
      this.drawRidge(ctx, scroll * 0.09, 0.09, 512, 128, 'mountainNear', night, 96);
      this.drawHazeBand(ctx, 430, 150);
      this.drawJungle(ctx, scroll * 0.17, night);
      this.drawHazeBand(ctx, 500, 130);
      this.drawMidLeaves(ctx, scroll * 0.34, night);

      if (!inMenu && this.mode !== 'online') this.drawRecordLine(ctx, night);

      if (!inMenu) {
        this.drawPipes(ctx, night);
        this.drawFruits(ctx, night);
        if (this.mode === 'online') this.drawPeer(ctx);
        this.drawMe(ctx);
      } else {
        this.drawMenuBirds(ctx);
      }

      this.drawGround(ctx, scroll, night);
      this.particles.draw(ctx);
      this.drawFloaters(ctx);
      this.drawAmbientFront(ctx, night);
      this.drawForeground(ctx, scroll, night);

      if (night > 0.01) {
        ctx.fillStyle = `rgba(8,22,48,${night * 0.13})`;
        ctx.fillRect(0, 0, VW, VH);
      }
      this.drawVignette(ctx);
      ctx.restore();

      if (this.flash > 0.01) {
        ctx.fillStyle = `rgba(255,120,90,${this.flash * 0.28})`;
        ctx.fillRect(0, 0, VW, VH);
      }

      if (inMenu) this.drawLogo();
    }

    drawSky(ctx, night) {
      // Градиент не пересоздаётся каждый кадр: кэш обновляется при заметном
      // изменении освещения или размера игрового поля.
      const level = Math.round(clamp(night, 0, 1) * 20) / 20;
      const key = `${this.palCacheKey}:${Math.ceil(VW)}:${level}`;
      if (!this.skyCache || this.skyCacheKey !== key) {
        const cache = document.createElement('canvas');
        cache.width = Math.max(1, Math.ceil(VW));
        cache.height = Math.max(1, Math.ceil(GROUND_Y + 40));
        const c = cache.getContext('2d');
        const gradient = c.createLinearGradient(0, 0, 0, GROUND_Y + 40);
        gradient.addColorStop(0, col('skyTop', level));
        gradient.addColorStop(0.62, col('skyBot', level));
        gradient.addColorStop(1, col('skyBot', level));
        c.fillStyle = gradient;
        c.fillRect(0, 0, cache.width, cache.height);
        this.skyCache = cache;
        this.skyCacheKey = key;
      }
      // Небольшой запас по краям, чтобы zoom-punch не открывал полосы.
      ctx.drawImage(this.skyCache, -8, -8, VW + 16, GROUND_Y + 56);
    }

    cloudSprite() {
      if (this._cloudSprite) return this._cloudSprite;
      const c = document.createElement('canvas');
      c.width = 240;
      c.height = 120;
      const g = c.getContext('2d');
      const puffs = [
        [66, 76, 42], [112, 62, 50], [162, 72, 44],
        [96, 86, 38], [142, 88, 36], [196, 86, 24]
      ];
      for (const p of puffs) {
        const rg = g.createRadialGradient(p[0], p[1], p[2] * 0.15, p[0], p[1], p[2]);
        rg.addColorStop(0, 'rgba(255,255,255,0.95)');
        rg.addColorStop(0.55, 'rgba(255,255,255,0.72)');
        rg.addColorStop(1, 'rgba(255,255,255,0)');
        g.fillStyle = rg;
        g.beginPath();
        g.arc(p[0], p[1], p[2], 0, TAU);
        g.fill();
      }
      this._cloudSprite = c;
      return c;
    }

    drawClouds(ctx, scroll, night) {
      const alpha = (1 - night * 0.75) * 0.55;
      if (alpha < 0.04) return;
      const spr = this.cloudSprite();
      const list = [
        [0.12, 92, 1.1, 0.028],
        [0.55, 156, 0.8, 0.02],
        [0.82, 66, 1.35, 0.034]
      ];
      ctx.save();
      ctx.globalAlpha = alpha;
      for (const item of list) {
        const w = 240 * item[2];
        const h = 120 * item[2];
        const span = VW + 320;
        const x = ((item[0] * VW - scroll * item[3]) % span + span) % span - 160;
        ctx.drawImage(spr, x, item[1], w, h);
      }
      ctx.restore();
    }

    drawStars(ctx, night) {
      if (night < 0.02) return;
      ctx.save();
      for (const s of this.stars) {
        const tw = 0.55 + Math.sin(this.time * 1.7 + s.p) * 0.45;
        ctx.globalAlpha = night * tw * 0.9;
        ctx.fillStyle = '#eaf6ff';
        ctx.beginPath();
        ctx.arc(s.x, s.y, s.r, 0, TAU);
        ctx.fill();
      }
      ctx.restore();
    }

    createGlowCache() {
      // Не создаём два радиальных градиента на каждом кадре: свечение
      // солнца и луны заранее растрируется и затем переиспользуется.
      const make = (size, inner, middle) => {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = size;
        const c = canvas.getContext('2d');
        const center = size / 2;
        const gradient = c.createRadialGradient(center, center, 2, center, center, center);
        gradient.addColorStop(0, inner);
        if (middle) gradient.addColorStop(0.45, middle);
        gradient.addColorStop(1, 'rgba(0,0,0,0)');
        c.fillStyle = gradient;
        c.fillRect(0, 0, size, size);
        return canvas;
      };
      this.glowCache = {
        sun: make(164, 'rgba(255,244,190,0.55)', 'rgba(255,224,140,0.16)'),
        moon: make(140, 'rgba(210,232,255,0.4)', null)
      };
    }

    drawSunMoon(ctx, night, scroll) {
      const x = VW * 0.76 - ((scroll * 0.012) % 90);
      const y = 118 + Math.sin(this.time * 0.25) * 3;

      if (night < 0.98) {
        ctx.save();
        ctx.globalAlpha = 1 - night;
        if (!this.glowCache) this.createGlowCache();
        ctx.drawImage(this.glowCache.sun, x - 82, y - 82, 164, 164);
        ctx.fillStyle = '#fff2b8';
        ctx.beginPath();
        ctx.arc(x, y, 27, 0, TAU);
        ctx.fill();
        ctx.restore();
      }

      if (night > 0.02) {
        ctx.save();
        ctx.globalAlpha = night;
        if (!this.glowCache) this.createGlowCache();
        ctx.drawImage(this.glowCache.moon, x + 18 - 70, y + 8 - 70, 140, 140);
        ctx.fillStyle = '#e8f1ff';
        ctx.beginPath();
        ctx.arc(x + 18, y + 8, 23, 0, TAU);
        ctx.fill();
        ctx.fillStyle = 'rgba(190,210,235,0.55)';
        ctx.beginPath();
        ctx.arc(x + 11, y + 2, 5.5, 0, TAU);
        ctx.fill();
        ctx.beginPath();
        ctx.arc(x + 24, y + 15, 3.6, 0, TAU);
        ctx.fill();
        ctx.restore();
      }
    }

    drawRidge(ctx, scrollScaled, parallax, baseY, step, colorKey, night, maxH) {
      const off = ((scrollScaled % step) + step) % step;
      const baseIndex = Math.floor(scrollScaled / step);
      const n = Math.ceil(VW / step) + 2;

      ctx.fillStyle = col(colorKey, night);
      ctx.beginPath();
      ctx.moveTo(-step * 2, VH);
      ctx.lineTo(-step * 2, baseY - 4);
      for (let i = -1; i <= n; i++) {
        const x = i * step - off;
        const k = baseIndex + i;
        const h = 40 + (hashString('ridge' + k) % maxH);
        ctx.quadraticCurveTo(x + step * 0.5, baseY - h, x + step, baseY - 6);
      }
      ctx.lineTo(VW + step * 2, baseY - 4);
      ctx.lineTo(VW + step * 2, VH);
      ctx.closePath();
      ctx.fill();

      // светлая кромка хребта — объём без градиента на кадр
      ctx.save();
      ctx.strokeStyle = col(colorKey, Math.max(0, night - 0.35), 0.38);
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(-step, baseY - 6);
      for (let i = -1; i <= n; i++) {
        const x = i * step - off;
        const k = baseIndex + i;
        const h = 40 + (hashString('ridge' + k) % maxH);
        ctx.quadraticCurveTo(x + step * 0.5, baseY - h, x + step, baseY - 6);
      }
      ctx.stroke();
      ctx.restore();
    }

    drawJungle(ctx, scrollScaled, night) {
      const step = 108;
      const off = ((scrollScaled % step) + step) % step;
      const baseIndex = Math.floor(scrollScaled / step);

      // дальний ярус
      ctx.fillStyle = col('jungleDark', night);
      ctx.beginPath();
      ctx.moveTo(-step, VH);
      for (let i = -1; i <= Math.ceil(VW / step) + 2; i++) {
        const x = i * step - off;
        const k = baseIndex + i;
        const h = 38 + (hashString('j1' + k) % 54);
        ctx.lineTo(x, 548);
        ctx.quadraticCurveTo(x + step * 0.55, 548 - h * 1.8, x + step, 548);
      }
      ctx.lineTo(VW + step, VH);
      ctx.closePath();
      ctx.fill();

      // стволы между кронами
      ctx.save();
      ctx.strokeStyle = col('jungleDark', night, 0.55);
      ctx.lineWidth = 6;
      ctx.lineCap = 'round';
      for (let i = -1; i <= Math.ceil(VW / step) + 2; i++) {
        const k = baseIndex + i;
        if (hashString('trunk' + k) % 3 !== 0) continue;
        const x = i * step - off + step * 0.5;
        const h = 60 + (hashString('trunkh' + k) % 46);
        ctx.beginPath();
        ctx.moveTo(x, 560);
        ctx.quadraticCurveTo(x + 6, 560 + h * 0.5, x + 2, 560 + h);
        ctx.stroke();
      }
      ctx.restore();

      // передний ярус
      ctx.fillStyle = col('jungle', night);
      ctx.beginPath();
      ctx.moveTo(-step, VH);
      for (let i = -1; i <= Math.ceil(VW / step) + 2; i++) {
        const x = i * step - off + 26;
        const k = baseIndex + i;
        const h = 24 + (hashString('j2' + k) % 40);
        ctx.lineTo(x, 566);
        ctx.quadraticCurveTo(x + step * 0.5, 566 - h * 1.6, x + step, 566);
      }
      ctx.lineTo(VW + step, VH);
      ctx.closePath();
      ctx.fill();

      // солнечная кромка на переднем ярусе
      ctx.save();
      ctx.strokeStyle = col('leaf', night, 0.3);
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      for (let i = -1; i <= Math.ceil(VW / step) + 2; i++) {
        const x = i * step - off + 26;
        const k = baseIndex + i;
        const h = 24 + (hashString('j2' + k) % 40);
        if (i === -1) ctx.moveTo(x, 566);
        ctx.quadraticCurveTo(x + step * 0.5, 566 - h * 1.6, x + step, 566);
      }
      ctx.stroke();
      ctx.restore();
    }

    drawMidLeaves(ctx, scrollScaled, night) {
      ctx.save();
      const sway = Math.sin(this.time * 0.6) * 6;
      this.palmLeaf(ctx, -18, 300 + sway, -0.35, 118, 30, col('leaf', night));
      this.palmLeaf(ctx, VW + 16, 258 - sway, Math.PI + 0.3, 106, 26, col('leaf', night));
      this.palmLeaf(ctx, -10, 470 - sway * 0.6, -0.9, 94, 24, col('leafFront', night));
      ctx.restore();
    }

    palmLeaf(ctx, x, y, angle, len, width, color) {
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(angle);

      // центральная жилка
      ctx.strokeStyle = color;
      ctx.globalAlpha = 0.92;
      ctx.lineWidth = 2.2;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.quadraticCurveTo(len * 0.5, -width * 0.22, len, -width * 0.05);
      ctx.stroke();

      // листочки вдоль жилки
      ctx.fillStyle = color;
      const leaflets = this.lowPower ? 3 : 5;
      for (let i = 1; i <= leaflets; i++) {
        const t = i / (leaflets + 1);
        const px = len * t;
        const py = -width * 0.42 * t * (1 - t) * 2 - width * 0.05 * t;
        const l = len * 0.24 * (1 - t * 0.4);
        for (let side = -1; side <= 1; side += 2) {
          ctx.save();
          ctx.translate(px, py);
          ctx.rotate(side * (0.68 + (1 - t) * 0.18));
          ctx.globalAlpha = 0.85 + (i % 2) * 0.1;
          ctx.beginPath();
          ctx.moveTo(0, 0);
          ctx.quadraticCurveTo(l * 0.5, -l * 0.28, l, 0);
          ctx.quadraticCurveTo(l * 0.5, l * 0.24, 0, 0);
          ctx.fill();
          ctx.restore();
        }
      }
      ctx.restore();
    }

    drawGround(ctx, scroll, night) {
      const g = ctx.createLinearGradient(0, GROUND_Y, 0, VH);
      g.addColorStop(0, col('ground', night));
      g.addColorStop(0.42, col('ground', night));
      g.addColorStop(1, col('groundDark', night));
      ctx.fillStyle = g;
      ctx.fillRect(0, GROUND_Y, VW, VH - GROUND_Y);

      // тёмная кромка и мягкая тень под ней
      ctx.fillStyle = col('groundDark', night, 0.7);
      ctx.fillRect(0, GROUND_Y, VW, 2.5);
      ctx.fillStyle = col('groundDark', night, 0.18);
      ctx.fillRect(0, GROUND_Y + 3, VW, 5);

      const step = 26;
      const off = ((scroll % step) + step) % step;

      // травяные пучки: по два-три стебля
      ctx.save();
      ctx.lineCap = 'round';
      for (let i = -1; i < VW / step + 2; i++) {
        const x = i * step - off;
        const k = Math.floor(i + scroll / step);
        const h = 6 + (hashString('g' + k) % 9);
        ctx.strokeStyle = col('bambooDark', night, 0.5);
        ctx.lineWidth = 1.7;
        ctx.beginPath();
        ctx.moveTo(x, GROUND_Y + 2);
        ctx.quadraticCurveTo(x + 2, GROUND_Y - h * 0.6, x + 4, GROUND_Y - h);
        ctx.stroke();
        if (h > 9) {
          ctx.strokeStyle = col('leaf', night, 0.45);
          ctx.lineWidth = 1.3;
          ctx.beginPath();
          ctx.moveTo(x + 2, GROUND_Y + 2);
          ctx.quadraticCurveTo(x + 7, GROUND_Y - h * 0.5, x + 9, GROUND_Y - h * 0.85);
          ctx.stroke();
        }
      }
      ctx.restore();

      // мелкие цветы
      if (!this.lowPower) {
        ctx.save();
        for (let i = 0; i < 7; i++) {
          const seed = hashString('fl' + (i + Math.floor(scroll / 140)));
          const x = ((i * 83 + (scroll * 0.9)) % (VW + 40)) - 20;
          const y = GROUND_Y + 20 + (seed % 44);
          const r = 1.6 + (seed % 3) * 0.5;
          ctx.fillStyle = seed % 2 ? 'rgba(255,236,160,0.85)' : 'rgba(255,168,180,0.8)';
          for (let p = 0; p < 4; p++) {
            const a = p * Math.PI / 2 + seed * 0.01;
            ctx.beginPath();
            ctx.ellipse(x + Math.cos(a) * r, y + Math.sin(a) * r * 0.7, r * 0.8, r * 0.55, a, 0, TAU);
            ctx.fill();
          }
          ctx.fillStyle = 'rgba(255,255,220,0.9)';
          ctx.beginPath();
          ctx.arc(x, y, r * 0.5, 0, TAU);
          ctx.fill();
        }
        ctx.restore();
      }

      // фактура песка и камешки
      ctx.fillStyle = col('groundDark', night, 0.28);
      const off2 = ((scroll * 0.6) % 44 + 44) % 44;
      const grains = this.lowPower ? 12 : 20;
      for (let i = 0; i < grains; i++) {
        const x = ((i * 37 + off2) % (VW + 40)) - 20;
        const y = GROUND_Y + 16 + ((i * 53) % 58);
        ctx.beginPath();
        ctx.ellipse(x, y, 4 + (i % 3), 1.6, 0, 0, TAU);
        ctx.fill();
      }
      ctx.save();
      ctx.fillStyle = col('groundDark', night, 0.45);
      const stones = this.lowPower ? 4 : 7;
      for (let i = 0; i < stones; i++) {
        const x = ((i * 61 + scroll * 0.8) % (VW + 30)) - 15;
        const y = GROUND_Y + 26 + ((i * 29) % 38);
        ctx.beginPath();
        ctx.ellipse(x, y, 2.6 + (i % 3), 1.8 + (i % 2), 0.4, 0, TAU);
        ctx.fill();
      }
      ctx.restore();
    }

    drawRecordLine(ctx, night) {
      const rd = this.recordDistance;
      if (!rd || rd < 1) return;
      const x = BIRD_X + (rd - this.me.distance);
      if (x < -50 || x > VW + 50) return;
      ctx.save();
      ctx.globalAlpha = this.recordBeaten ? 0.1 : 0.22;
      ctx.strokeStyle = col('sun', night);
      ctx.lineWidth = 1.4;
      ctx.setLineDash([7, 9]);
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, GROUND_Y);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = this.recordBeaten ? 0.25 : 0.6;
      ctx.fillStyle = col('sun', night);
      ctx.beginPath();
      ctx.moveTo(x, 26);
      ctx.lineTo(x + 15, 32);
      ctx.lineTo(x, 38);
      ctx.closePath();
      ctx.fill();
      ctx.font = '700 9px "Segoe UI", system-ui, sans-serif';
      ctx.textAlign = x > VW - 80 ? 'right' : 'left';
      ctx.fillStyle = 'rgba(255,255,255,0.55)';
      ctx.fillText('РЕКОРД', x > VW - 80 ? x - 4 : x + 4, 20);
      ctx.restore();
    }

    drawPipes(ctx, night) {
      const list = this.pipeField.visible(this.me.distance);
      for (const item of list) {
        const p = item.pipe;
        const sx = item.sx;
        const topH = p.topHeight();
        const botY = p.bottomY();

        this.drawBamboo(ctx, sx, -24, PIPE_W, topH + 24, night);
        this.drawBamboo(ctx, sx, botY, PIPE_W, GROUND_Y - botY + 8, night);

        this.drawBambooCap(ctx, sx, topH, night, true);
        this.drawBambooCap(ctx, sx, botY, night, false);

        // Воздушная перспектива: дальние трубы слегка «растворяются»
        // в фоне, но остаются достаточно контрастными для чтения.
        if (!this.lowPower) {
          const dx = Math.abs(item.sx + PIPE_W / 2 - BIRD_X);
          const depth = clamp(dx / (VW * 1.15), 0, 1);
          const haze = depth * depth * 0.16;
          if (haze > 0.012) {
            ctx.fillStyle = col('skyBot', night, haze);
            roundRect(ctx, sx - 6, -24, PIPE_W + 12, topH + 32, 12);
            ctx.fill();
            roundRect(ctx, sx - 6, botY - 8, PIPE_W + 12, GROUND_Y - botY + 16, 12);
            ctx.fill();
          }
        }

        this.drawPipeLeaves(ctx, sx + PIPE_W * 0.5, topH - 4, night, p.sway, true);
        this.drawPipeLeaves(ctx, sx + PIPE_W * 0.5, botY + 4, night, p.sway + 1.6, false);
      }
    }

    drawBamboo(ctx, x, y, w, h, night) {
      if (h <= 0) return;
      // Трубы — игровой слой: ночью темнеем только частично, иначе
      // тёмный бамбук сливается с фоном и читается хуже.
      const bn = night * 0.62;
      const g = ctx.createLinearGradient(x, 0, x + w, 0);
      g.addColorStop(0, col('bambooDark', bn));
      g.addColorStop(0.12, col('bamboo', bn));
      g.addColorStop(0.3, col('bambooLight', bn));
      g.addColorStop(0.52, col('bambooLight', bn));
      g.addColorStop(0.76, col('bamboo', bn));
      g.addColorStop(1, col('bambooDark', bn));
      ctx.fillStyle = g;
      roundRect(ctx, x, y, w, h, 12);
      ctx.fill();

      // продольные волокна
      ctx.save();
      ctx.globalAlpha = 0.2;
      ctx.strokeStyle = col('bambooDark', bn);
      ctx.lineWidth = 1;
      for (let i = 0; i < 4; i++) {
        const fx = x + 9 + (i * 13) % Math.max(8, w - 16);
        ctx.beginPath();
        ctx.moveTo(fx, y + 6);
        ctx.lineTo(fx + (i % 2 ? 1.2 : -1.2), y + h - 6);
        ctx.stroke();
      }
      ctx.restore();

      // узлы: канавка, светлый валик и редкие побеги
      ctx.save();
      for (let ny = y + 34; ny < y + h - 10; ny += 48) {
        ctx.strokeStyle = col('bambooDark', bn, 0.72);
        ctx.lineWidth = 2.4;
        ctx.beginPath();
        ctx.moveTo(x + 2, ny);
        ctx.quadraticCurveTo(x + w / 2, ny + 4.5, x + w - 2, ny);
        ctx.stroke();
        ctx.strokeStyle = col('bambooLight', bn, 0.5);
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(x + 2, ny + 4);
        ctx.quadraticCurveTo(x + w / 2, ny + 8.5, x + w - 2, ny + 4);
        ctx.stroke();
        if ((Math.floor(ny / 48) & 1) === 0) {
          ctx.strokeStyle = col('bambooDark', bn, 0.55);
          ctx.lineWidth = 1.3;
          ctx.beginPath();
          ctx.moveTo(x + w - 2, ny + 2);
          ctx.quadraticCurveTo(x + w + 4, ny - 1, x + w + 6, ny - 7);
          ctx.stroke();
        }
      }
      ctx.restore();

      // объём: блик слева и тень у правой кромки
      ctx.fillStyle = col('bambooLight', bn, 0.5);
      roundRect(ctx, x + 9, y + 5, 6.5, Math.max(0, h - 10), 3);
      ctx.fill();
      ctx.fillStyle = col('bambooDark', bn, 0.22);
      roundRect(ctx, x + w - 9, y + 5, 6, Math.max(0, h - 10), 3);
      ctx.fill();
    }

    drawBambooCap(ctx, x, edgeY, night, isTop) {
      const w = PIPE_W + 12;
      const h = 26;
      const y = isTop ? edgeY - h + 6 : edgeY - 6;
      const rimY = isTop ? y + h : y;
      const bn = night * 0.62;

      // контактная тень: стык перестаёт выглядеть плоским
      ctx.save();
      ctx.globalAlpha = 0.34;
      ctx.fillStyle = col('bambooDark', bn);
      ctx.beginPath();
      ctx.ellipse(x - 6 + w / 2, isTop ? y + h + 1 : y - 1, w * 0.44, 4.5, 0, 0, TAU);
      ctx.fill();
      ctx.restore();

      // тело шапки
      const g = ctx.createLinearGradient(0, y, 0, y + h);
      g.addColorStop(0, col('bambooLight', bn));
      g.addColorStop(0.5, col('bamboo', bn));
      g.addColorStop(1, col('bambooDark', bn));
      ctx.fillStyle = g;
      roundRect(ctx, x - 6, y, w, h, 9);
      ctx.fill();

      // тёмное устье трубы
      ctx.fillStyle = col('bambooDark', bn, 0.92);
      ctx.beginPath();
      ctx.ellipse(x - 6 + w / 2, rimY, w * 0.42, 4.6, 0, 0, TAU);
      ctx.fill();
      ctx.fillStyle = 'rgba(0,0,0,0.28)';
      ctx.beginPath();
      ctx.ellipse(x - 6 + w / 2, rimY, w * 0.34, 3.0, 0, 0, TAU);
      ctx.fill();

      // светлая кромка устья
      ctx.strokeStyle = col('bambooLight', bn, 0.7);
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      ctx.ellipse(x - 6 + w / 2, rimY - (isTop ? 1.6 : -1.6), w * 0.45, 5.0, 0, 0, TAU);
      ctx.stroke();

      // боковой контур
      ctx.strokeStyle = col('bambooDark', bn, 0.5);
      ctx.lineWidth = 1.6;
      roundRect(ctx, x - 6, y, w, h, 9);
      ctx.stroke();

      // мох на внешней стороне шапки
      ctx.save();
      ctx.fillStyle = col('leaf', bn, 0.48);
      for (let i = 0; i < 3; i++) {
        const mx = x - 2 + (i * 23) % (w - 12);
        const my = isTop ? y + 3 + (i % 2) * 4 : y + h - 5 - (i % 2) * 4;
        ctx.beginPath();
        ctx.ellipse(mx, my, 4.5 + (i % 2) * 2, 2.0, -0.18, 0, TAU);
        ctx.fill();
      }
      ctx.restore();
    }

    drawPipeLeaves(ctx, cx, cy, night, phase, up) {
      ctx.save();
      const dir = up ? -1 : 1;
      const leaves = this.lowPower ? 2 : 4;
      for (let i = 0; i < leaves; i++) {
        const a = phase + i * 0.9;
        const len = 19 + i * 4;
        ctx.save();
        ctx.translate(cx + (i - (leaves - 1) / 2) * 8, cy);
        ctx.rotate(dir * (0.42 + Math.sin(a) * 0.14) + (i - (leaves - 1) / 2) * 0.34);
        ctx.fillStyle = col('leaf', night, 0.96);
        featherShape(ctx, 0, 0, 0, len, 4.0);
        ctx.fill();
        ctx.globalAlpha = 0.55;
        ctx.strokeStyle = col('leafFront', night);
        ctx.lineWidth = 0.8;
        ctx.beginPath();
        ctx.moveTo(2, 0);
        ctx.lineTo(len - 2, 0);
        ctx.stroke();
        ctx.globalAlpha = 0.5;
        for (let k = 1; k <= (this.lowPower ? 1 : 2); k++) {
          const px = len * (k / 3);
          ctx.beginPath();
          ctx.moveTo(px, 0);
          ctx.lineTo(px + 4.5, -2.6);
          ctx.stroke();
          ctx.beginPath();
          ctx.moveTo(px, 0);
          ctx.lineTo(px + 4.5, 2.6);
          ctx.stroke();
        }
        ctx.restore();
      }
      ctx.restore();
    }

    drawFruits(ctx, night) {
      const list = this.pipeField.visible(this.me.distance);
      for (const item of list) {
        const p = item.pipe;
        if (p.fruit && !this.me.collected.has(p.index)) {
          const x = item.sx + PIPE_W / 2;
          const y = p.fy + Math.sin(this.time * 2 + p.index) * 3;
          this.drawFruit(ctx, x, y, p.fruit, night);
        }

        const ringKey = -(p.index + 1);
        if (p.ring && !this.me.collected.has(ringKey)) {
          const x = item.sx + PIPE_W / 2;
          const y = p.ringY + Math.sin(this.time * 2.4 + p.index) * 2;
          this.drawGoldenRing(ctx, x, y, night);
        }
      }
    }

    drawGoldenRing(ctx, x, y, night) {
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(Math.sin(this.time * 1.8) * 0.08);
      const g = ctx.createLinearGradient(-14, -21, 14, 21);
      g.addColorStop(0, '#fff7cc');
      g.addColorStop(0.42, '#ffd75e');
      g.addColorStop(0.74, '#e0a11c');
      g.addColorStop(1, '#b07410');
      ctx.shadowColor = 'rgba(255,216,74,0.8)';
      ctx.shadowBlur = this.lowPower ? 4 : 12;
      ctx.strokeStyle = g;
      ctx.lineWidth = 4.2;
      ctx.beginPath();
      ctx.ellipse(0, 0, 15, 21, 0, 0, TAU);
      ctx.stroke();
      ctx.shadowBlur = 0;
      // внутренняя тень
      ctx.strokeStyle = 'rgba(120,70,10,0.5)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.ellipse(0, 0, 12.2, 18.1, 0, 0, TAU);
      ctx.stroke();
      // бегущий блик
      const a0 = (this.time * 1.7) % TAU;
      ctx.strokeStyle = 'rgba(255,255,238,0.95)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.ellipse(0, 0, 15, 21, 0, a0, a0 + 0.7);
      ctx.stroke();
      // подвеска-искра
      ctx.fillStyle = '#fff8d2';
      ctx.beginPath();
      ctx.moveTo(0, -25.2);
      ctx.lineTo(2.1, -21.6);
      ctx.lineTo(0, -18.2);
      ctx.lineTo(-2.1, -21.6);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    }

    drawFruit(ctx, x, y, kind, night) {
      ctx.save();
      ctx.translate(x, y);

      if (kind === 1) {
        // гроздь бананов: задний плод, затем передний
        for (let i = 1; i >= 0; i--) {
          ctx.save();
          ctx.translate(i ? -7 : 0, i ? 6 : 0);
          ctx.rotate(i ? 0.14 : -0.42);
          ctx.scale(i ? 0.8 : 1, i ? 0.8 : 1);
          if (i) ctx.globalAlpha = 0.85;
          const bg = ctx.createLinearGradient(-9, -6, 8, 9);
          bg.addColorStop(0, '#fff0a3');
          bg.addColorStop(0.45, '#ffd84d');
          bg.addColorStop(1, '#dfa019');
          ctx.fillStyle = bg;
          ctx.beginPath();
          ctx.moveTo(-8.6, 7.2);
          ctx.quadraticCurveTo(-4.5, -9.5, 8.4, -7.6);
          ctx.quadraticCurveTo(5.2, -1.8, 2.2, 4.4);
          ctx.quadraticCurveTo(-2.6, 10.8, -8.6, 7.2);
          ctx.closePath();
          ctx.fill();
          ctx.strokeStyle = 'rgba(255,250,190,0.7)';
          ctx.lineWidth = 1.1;
          ctx.beginPath();
          ctx.moveTo(-7.2, 5.6);
          ctx.quadraticCurveTo(-3.6, -7.4, 7.2, -6.2);
          ctx.stroke();
          ctx.fillStyle = '#8a5a12';
          ctx.beginPath();
          ctx.ellipse(-8.4, 7.0, 1.5, 1.0, 0.5, 0, TAU);
          ctx.fill();
          ctx.fillStyle = '#6f7a22';
          ctx.beginPath();
          ctx.ellipse(8.2, -7.4, 1.5, 1.0, -0.5, 0, TAU);
          ctx.fill();
          ctx.restore();
        }
      } else if (kind === 2) {
        // манго
        ctx.rotate(-0.18);
        const mg = ctx.createRadialGradient(-3, -4, 1, 0, 1, 11);
        mg.addColorStop(0, '#ffe37a');
        mg.addColorStop(0.45, '#ffb02e');
        mg.addColorStop(1, '#e8552f');
        ctx.fillStyle = mg;
        ctx.beginPath();
        ctx.ellipse(0, 0, 8.8, 10.6, -0.28, 0, TAU);
        ctx.fill();
        ctx.globalAlpha = 0.55;
        ctx.fillStyle = '#ff4f4f';
        ctx.beginPath();
        ctx.ellipse(3.2, 3.0, 4.6, 5.6, -0.35, 0, TAU);
        ctx.fill();
        ctx.globalAlpha = 1;
        ctx.fillStyle = 'rgba(255,255,230,0.55)';
        ctx.beginPath();
        ctx.ellipse(-3.2, -3.8, 3.0, 4.2, -0.4, 0, TAU);
        ctx.fill();
        const lg = ctx.createLinearGradient(2, -8, 12, -15);
        lg.addColorStop(0, '#2f8f4a');
        lg.addColorStop(1, '#61c26a');
        ctx.fillStyle = lg;
        ctx.beginPath();
        ctx.moveTo(4.6, -8.6);
        ctx.quadraticCurveTo(8.4, -14.6, 13.2, -13.2);
        ctx.quadraticCurveTo(10.4, -8.4, 4.6, -8.6);
        ctx.closePath();
        ctx.fill();
        ctx.strokeStyle = 'rgba(20,80,35,0.65)';
        ctx.lineWidth = 0.6;
        ctx.beginPath();
        ctx.moveTo(5.2, -8.9);
        ctx.lineTo(12.0, -12.6);
        ctx.stroke();
        ctx.strokeStyle = '#6b4a1f';
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(1.6, -8.4);
        ctx.lineTo(4.4, -9.0);
        ctx.stroke();
      } else {
        // звезда
        const pulse = 1 + Math.sin(this.time * 6) * 0.08;
        ctx.scale(pulse, pulse);
        ctx.shadowColor = 'rgba(255,231,120,0.9)';
        ctx.shadowBlur = this.lowPower ? 5 : 14;
        const sg = ctx.createRadialGradient(0, 0, 1, 0, 0, 12);
        sg.addColorStop(0, '#fffbe0');
        sg.addColorStop(0.5, '#ffe36e');
        sg.addColorStop(1, '#f0a91e');
        ctx.fillStyle = sg;
        starPath(ctx, 0, 0, 11.5, 5);
        ctx.fill();
        ctx.shadowBlur = 0;
        ctx.globalAlpha = 0.3;
        ctx.fillStyle = '#fff6b0';
        for (let i = 0; i < 5; i++) {
          const a = -Math.PI / 2 + i * TAU / 5;
          ctx.beginPath();
          ctx.moveTo(0, 0);
          ctx.lineTo(Math.cos(a) * 4.4, Math.sin(a) * 4.4);
          ctx.lineTo(Math.cos(a + 0.45) * 10.4, Math.sin(a + 0.45) * 10.4);
          ctx.closePath();
          ctx.fill();
        }
        ctx.globalAlpha = 1;
        ctx.fillStyle = 'rgba(255,255,255,0.8)';
        starPath(ctx, 0, 0, 4.2, 5);
        ctx.fill();
        ctx.save();
        ctx.rotate(this.time * 2.4);
        ctx.strokeStyle = 'rgba(255,255,235,0.9)';
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(0, -14.5);
        ctx.lineTo(0, -10.5);
        ctx.moveTo(-2, -12.5);
        ctx.lineTo(2, -12.5);
        ctx.stroke();
        ctx.restore();
      }

      ctx.restore();
    }

    drawMe(ctx) {
      const x = BIRD_X;
      const y = this.me.y;
      const s = SPECIES[this.me.species] || SPECIES.ara;

      // Тень сжимается и бледнеет с высотой — так читается дистанция
      // до земли без дополнительных подсказок.
      const height = clamp((GROUND_Y - y) / GROUND_Y, 0, 1);
      const shrink = 1 - height * 0.42;
      ctx.save();
      ctx.globalAlpha = 0.2 * (1 - height * 0.72) + 0.02;
      ctx.fillStyle = '#000';
      ctx.beginPath();
      ctx.ellipse(x + 4, GROUND_Y - 2, 26 * shrink, 6 * shrink, 0, 0, TAU);
      ctx.fill();
      ctx.restore();

      if (this.elapsed < this.me.invUntil && this.me.alive) {
        ctx.save();
        ctx.globalAlpha = 0.45 + Math.sin(this.time * 12) * 0.18;
        ctx.strokeStyle = '#ffe36e';
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.arc(x, y, 26, 0, TAU);
        ctx.stroke();
        ctx.restore();
      }

      drawParrot(ctx, x, y, this.me.rot, this.me.species, this.me.wing, {
        scale: 1,
        wingAmp: 0.42 + this.me.wingKick * 0.75,
        squash: this.me.wingKick,
        lag: this.me.rot - this.birdSmoothRot
      });
    }

    drawPeer(ctx) {
      if (!this.net.peer) return;
      const x = this.peerX();
      const y = this.peerVis.y;
      const species = this.net.peer.species || 'grey';

      const offscreen = x < -30 || x > VW + 30;
      if (offscreen) {
        const edgeX = x < 0 ? 16 : VW - 16;
        ctx.save();
        ctx.globalAlpha = 0.9;
        ctx.fillStyle = 'rgba(6,24,26,0.7)';
        ctx.beginPath();
        ctx.arc(edgeX, clamp(y, 40, VH - 40), 13, 0, TAU);
        ctx.fill();
        ctx.fillStyle = '#fff';
        ctx.beginPath();
        const dir = x < 0 ? -1 : 1;
        ctx.moveTo(edgeX + dir * 5, clamp(y, 40, VH - 40));
        ctx.lineTo(edgeX - dir * 4, clamp(y, 40, VH - 40) - 6);
        ctx.lineTo(edgeX - dir * 4, clamp(y, 40, VH - 40) + 6);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
        return;
      }

      // тень
      ctx.save();
      ctx.globalAlpha = 0.12;
      ctx.fillStyle = '#000';
      ctx.beginPath();
      ctx.ellipse(x + 4, clamp(y + 34, 0, GROUND_Y - 2), 22, 5, 0, 0, TAU);
      ctx.fill();
      ctx.restore();

      drawParrot(ctx, x, y, this.peerVis.rot, species, this.peerVis.wing, {
        scale: 0.96,
        alpha: 0.86,
        wingAmp: 0.46
      });

      const name = (this.net.peer.name || 'Соперник').slice(0, 12);
      ctx.save();
      ctx.font = '600 10px "Segoe UI", system-ui, sans-serif';
      const w = Math.max(44, ctx.measureText(name).width + 14);
      roundRect(ctx, x - w / 2, y - 46, w, 17, 8);
      ctx.fillStyle = 'rgba(4,20,22,0.55)';
      ctx.fill();
      ctx.fillStyle = 'rgba(255,255,255,0.86)';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(name, x, y - 37);
      ctx.restore();
    }

    drawMenuBirds(ctx) {
      const t = this.time;
      const bx = VW * 0.24 + Math.sin(t * 0.5) * 26;
      const by = 250 + Math.sin(t * 1.1) * 14;
      drawParrot(ctx, bx, by, Math.sin(t * 1.2) * 0.1, this.settings.species, t * 6.5, {
        scale: 1.15,
        alpha: 0.9,
        wingAmp: 0.5
      });
      drawParrot(ctx, VW * 0.78 + Math.cos(t * 0.42) * 22, 200 + Math.cos(t * 0.9) * 12, Math.sin(t) * 0.08,
        'cockatoo', t * 6 + 2, { scale: 0.78, alpha: 0.55, wingAmp: 0.45 });
    }

    drawForeground(ctx, scroll, night) {
      this.drawVines(ctx, scroll, night);
      ctx.save();
      ctx.fillStyle = col('leafFront', night);
      ctx.globalAlpha = 0.95;
      const sway = Math.sin(this.time * 0.8) * 5;
      this.palmLeaf(ctx, -24, VH - 30 + sway, -0.55, 150, 40, col('leafFront', night));
      this.palmLeaf(ctx, VW + 24, VH - 46 - sway, Math.PI + 0.55, 138, 36, col('leafFront', night));
      ctx.restore();
    }

    drawVines(ctx, scroll, night) {
      if (this.lowPower) return;
      if (this.state === STATE.MENU || this.state === STATE.LOBBY) return;
      // Лиана пересекает кадр примерно раз в 6 секунд. Полупрозрачная,
      // поэтому не мешает читать трубы, но добавляет глубину.
      const period = 860;
      const idx = Math.floor((scroll + 260) / period);
      const local = ((scroll + 260) % period) / period;
      if (local < 0.1 || local > 0.62) return;
      const t = (local - 0.1) / 0.52;
      const fromLeft = (hashString('vine' + idx) & 1) === 0;
      const x0 = (fromLeft ? 42 : VW - 42) + (fromLeft ? 1 : -1) * t * (VW - 84);
      const sway = Math.sin(this.time * 1.3 + idx) * 16;
      const len = VH * (0.26 + (hashString('vlen' + idx) % 12) / 100);
      ctx.save();
      ctx.strokeStyle = col('leafFront', night, 0.62);
      ctx.lineWidth = 4.6;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(x0, -10);
      ctx.quadraticCurveTo(x0 + sway, len * 0.55, x0 + sway * 1.6, len);
      ctx.stroke();
      ctx.strokeStyle = col('leafFront', night, 0.28);
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(x0 - 1.2, -8);
      ctx.quadraticCurveTo(x0 + sway - 1.2, len * 0.55, x0 + sway * 1.6 - 1.2, len);
      ctx.stroke();
      for (let i = 1; i <= 5; i++) {
        const p = i / 6;
        const px = x0 + sway * p * 1.2;
        const py = len * p;
        const dir = i % 2 ? 1 : -1;
        ctx.save();
        ctx.translate(px, py);
        ctx.rotate(dir * (0.55 + Math.sin(this.time * 1.4 + i) * 0.1) + (fromLeft ? 0 : Math.PI));
        ctx.globalAlpha = 0.5;
        ctx.fillStyle = col('leafFront', night);
        featherShape(ctx, 0, 0, 0, 20 + (i % 3) * 4, 5.4);
        ctx.fill();
        ctx.globalAlpha = 0.7;
        ctx.strokeStyle = col('leaf', night, 0.5);
        ctx.lineWidth = 0.7;
        ctx.beginPath();
        ctx.moveTo(2, 0);
        ctx.lineTo(16 + (i % 3) * 4, 0);
        ctx.stroke();
        ctx.restore();
      }
      ctx.restore();
    }

    drawVignette(ctx) {
      // Затемнение — полностью статичный слой, поэтому рисуем его из кэша.
      if (!this.vignetteCache) {
        const cache = document.createElement('canvas');
        cache.width = Math.max(1, Math.ceil(VW));
        cache.height = Math.max(1, Math.ceil(VH));
        const c = cache.getContext('2d');
        const gradient = c.createRadialGradient(VW / 2, VH / 2, VH * 0.32, VW / 2, VH / 2, VH * 0.85);
        gradient.addColorStop(0, 'rgba(0,0,0,0)');
        gradient.addColorStop(0.75, 'rgba(0,0,0,0.08)');
        gradient.addColorStop(1, 'rgba(0,0,0,0.38)');
        c.fillStyle = gradient;
        c.fillRect(0, 0, cache.width, cache.height);
        this.vignetteCache = cache;
      }
      ctx.drawImage(this.vignetteCache, 0, 0, VW, VH);
    }
  }

  /* ===================== вспомогательная графика ================== */

  function roundRect(ctx, x, y, w, h, r) {
    const rr = Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.lineTo(x + w - rr, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
    ctx.lineTo(x + w, y + h - rr);
    ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
    ctx.lineTo(x + rr, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
    ctx.lineTo(x, y + rr);
    ctx.quadraticCurveTo(x, y, x + rr, y);
    ctx.closePath();
  }

  function starPath(ctx, cx, cy, outer, points) {
    const inner = outer * 0.45;
    ctx.beginPath();
    for (let i = 0; i < points * 2; i++) {
      const r = i % 2 === 0 ? outer : inner;
      const a = -Math.PI / 2 + (i * Math.PI) / points;
      const x = cx + Math.cos(a) * r;
      const y = cy + Math.sin(a) * r;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
  }

  /* ============================ запуск =========================== */

  let instance = null;

  window.ParrotFlapBoot = function (joinRoom, source, mqttConnect) {
    if (instance) return;
    const start = () => {
      instance = new Game();
      window.__PF = { game: instance, net: instance.net };
      instance.boot(joinRoom, source, mqttConnect);
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', start, { once: true });
    } else {
      start();
    }
  };
})();
