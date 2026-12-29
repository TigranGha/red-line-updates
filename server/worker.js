// Сервер Red Line: комнаты по короткому коду, список открытых комнат и сохранения в облаке.
// Сам в игру не вмешивается: ведёт её телефон хозяина, а сервер только передаёт посылки.
import { DurableObject } from "cloudflare:workers";

const SEATS = 4;                 // мест в комнате вместе с хозяином
const AWAY = 45_000;             // столько ждём того, у кого пропала связь
const FRESH = 180_000;           // комната без вестей пропадает из списка
const BIG = 8 << 20;             // самая большая посылка
const FAST = 150;                // посылок в секунду от одного телефона
const SAVE = 6 << 20;            // самое большое сохранение
const PIECE = 1 << 20;

const json = (data, status = 200) => Response.json(data, { status, headers: { "cache-control": "no-store" } });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/") return new Response("Red Line: сервер работает");
    if (url.pathname === "/rooms") return json(await env.HALL.getByName("hall").list());
    if (url.pathname === "/room") {
      if (request.headers.get("Upgrade") !== "websocket") return json({ error: "websocket" }, 426);
      const code = url.searchParams.get("code") || "";
      if (code) return /^\d{5}$/.test(code) ? env.ROOM.getByName(code).fetch(request) : json({ error: "code" }, 400);
      for (let i = 0; i < 12; i++) {
        const fresh = String(10000 + crypto.getRandomValues(new Uint32Array(1))[0] % 90000);
        const room = env.ROOM.getByName(fresh);
        if (await room.claim(fresh)) return room.fetch(request);
      }
      return json({ error: "busy" }, 503);
    }
    if (url.pathname === "/vault") {
      const key = request.headers.get("x-code") || "";
      if (!/^[A-Z2-9]{16}$/.test(key)) return json({ error: "code" }, 400);
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("red-line:" + key)));
      const vault = env.VAULT.getByName([...hash].map((x) => x.toString(16).padStart(2, "0")).join(""));
      if (request.method === "GET" || request.method === "DELETE") return vault.fetch(request);
      if (request.method === "PUT") {
        if (Number(request.headers.get("content-length") || 0) > SAVE) return json({ error: "big" }, 413);
        return vault.fetch(request);
      }
    }
    return json({ error: "path" }, 404);
  },
};

/** Одна комната. Номер 1 всегда хозяин. */
export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.speed = new Map();
  }

  /** Код свободен? Тогда он наш. */
  async claim(code) {
    if (await this.ctx.storage.get("code")) return false;
    await this.ctx.storage.put({ code, away: {} });
    await this.ctx.storage.setAlarm(Date.now() + AWAY);
    return true;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const [client, server] = Object.values(new WebSocketPair());
    const no = (why) => {
      server.accept();
      server.send(JSON.stringify({ t: "no", why }));
      server.close(4000, why);
      return new Response(null, { status: 101, webSocket: client });
    };
    const code = await this.ctx.storage.get("code");
    const away = (await this.ctx.storage.get("away")) || {};
    const token = (url.searchParams.get("token") || "").slice(0, 64);
    const joining = url.searchParams.has("code") && !url.searchParams.has("host");
    if (!code) return no("none");
    if (token.length < 16) return no("token");
    let id = 0;
    let back = false;
    // Старый игрок вернулся: место за ним. Прежнее соединение могло ещё не закрыться.
    for (const ws of this.ctx.getWebSockets()) {
      const who = ws.deserializeAttachment();
      if (who?.token === token) {
        id = who.id;
        back = true;
        ws.serializeAttachment({ id: 0, token: "" });
        ws.close(4001, "moved");
      }
    }
    for (const key of Object.keys(away)) {
      if (away[key].token === token) {
        id = Number(key);
        back = true;
        delete away[key];
      }
    }
    if (!id) {
      const live = this.people();
      if (!joining) {
        if (live.has(1) || away[1]) return no("none");
        id = 1;
      } else {
        if (!live.has(1) && !away[1]) return no("none");
        if (live.size + Object.keys(away).length >= SEATS) return no("full");
        id = 2 + (crypto.getRandomValues(new Uint32Array(1))[0] % 2_000_000_000);
      }
    }
    await this.ctx.storage.put("away", away);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ id, token });
    const others = [...this.people().keys()].filter((x) => x !== id);
    server.send(JSON.stringify({ t: "welcome", id, code, back, people: others }));
    for (const [other, ws] of this.people()) if (other !== id) this.post(ws, JSON.stringify({ t: back ? "back" : "in", id }));
    return new Response(null, { status: 101, webSocket: client });
  }

  people() {
    const out = new Map();
    for (const ws of this.ctx.getWebSockets()) {
      const who = ws.deserializeAttachment();
      if (who?.id && ws.readyState === WebSocket.OPEN) out.set(who.id, ws);
    }
    return out;
  }

  post(ws, data) {
    try { ws.send(data); } catch { /* уже закрыт */ }
  }

  async webSocketMessage(ws, data) {
    const me = ws.deserializeAttachment();
    if (!me?.id) return;
    const now = Math.floor(Date.now() / 1000);
    const pace = this.speed.get(me.id);
    if (pace && pace[0] === now) {
      if (++pace[1] > FAST) return ws.close(4002, "fast");
    } else this.speed.set(me.id, [now, 1]);
    if (typeof data === "string") {
      if (me.id !== 1 || data.length > 2000) return;
      let note;
      try { note = JSON.parse(data); } catch { return; }
      if (note.t === "info") return this.tell(note);
      if (note.t === "kick") {
        const target = this.people().get(note.id);
        if (target && note.id !== 1) target.close(4003, "kick");
      }
      return;
    }
    if (data.byteLength < 5 || data.byteLength > BIG) return;
    const view = new DataView(data);
    const to = view.getInt32(0, true);
    view.setInt32(0, me.id, true);
    const people = this.people();
    if (me.id !== 1) {
      // Друзья говорят только с хозяином.
      if (people.has(1)) this.post(people.get(1), data);
      return;
    }
    for (const [id, other] of people) if (id !== 1 && (to === 0 || to === id || (to < 0 && id !== -to))) this.post(other, data);
  }

  /** Хозяин рассказывает о комнате: её видно в списке, если она открытая. */
  async tell(note) {
    const code = await this.ctx.storage.get("code");
    if (!code) return;
    const text = (x, n) => String(x ?? "").replace(/[\u0000-\u001f<>]/g, "").slice(0, n);
    const number = (x) => Math.max(0, Math.min(1e6, Number(x) | 0));
    await this.env.HALL.getByName("hall").put(code, note.open ? { code, name: text(note.name, 24), mode: text(note.mode, 12), day: number(note.day), many: number(note.many), most: number(note.most), rules: number(note.rules) } : null);
  }

  async webSocketClose(ws, code) {
    const me = ws.deserializeAttachment();
    try { ws.close(code === 1005 || code === 1006 ? 1000 : code); } catch { /* уже закрыт */ }
    if (!me?.id) return;
    ws.serializeAttachment({ id: 0, token: "" });
    this.speed.delete(me.id);
    if (code === 1000 || code === 4002 || code === 4003) return this.leave(me.id);
    const away = (await this.ctx.storage.get("away")) || {};
    away[me.id] = { token: me.token, until: Date.now() + AWAY };
    await this.ctx.storage.put("away", away);
    await this.ctx.storage.setAlarm(Date.now() + AWAY);
    for (const [id, other] of this.people()) if (id !== me.id) this.post(other, JSON.stringify({ t: "away", id: me.id }));
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws, 1006);
  }

  async leave(id) {
    if (id === 1) return this.shut();
    for (const [other, ws] of this.people()) if (other !== id) this.post(ws, JSON.stringify({ t: "out", id }));
  }

  async shut() {
    const code = await this.ctx.storage.get("code");
    for (const ws of this.ctx.getWebSockets()) {
      this.post(ws, JSON.stringify({ t: "gone" }));
      ws.serializeAttachment({ id: 0, token: "" });
      try { ws.close(4004, "gone"); } catch { /* уже закрыт */ }
    }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    if (code) await this.env.HALL.getByName("hall").put(code, null);
  }

  /** Кто не вернулся вовремя, тот вышел. */
  async alarm() {
    const away = (await this.ctx.storage.get("away")) || {};
    const now = Date.now();
    let next = 0;
    for (const id of Object.keys(away)) {
      if (away[id].until <= now + 500) {
        delete away[id];
        if (id === "1") return this.shut();
        await this.leave(Number(id));
      } else next = next ? Math.min(next, away[id].until) : away[id].until;
    }
    if (!this.people().has(1) && !away[1]) return this.shut();
    await this.ctx.storage.put("away", away);
    if (next) await this.ctx.storage.setAlarm(next);
  }
}

/** Список открытых комнат. */
export class Hall extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS rooms (code TEXT PRIMARY KEY, info TEXT NOT NULL, seen INTEGER NOT NULL)");
  }

  put(code, info) {
    if (info) this.ctx.storage.sql.exec("INSERT OR REPLACE INTO rooms VALUES (?, ?, ?)", code, JSON.stringify(info), Date.now());
    else this.ctx.storage.sql.exec("DELETE FROM rooms WHERE code = ?", code);
  }

  list() {
    this.ctx.storage.sql.exec("DELETE FROM rooms WHERE seen < ?", Date.now() - FRESH);
    return this.ctx.storage.sql.exec("SELECT info FROM rooms ORDER BY seen DESC LIMIT 60").toArray().map((r) => JSON.parse(r.info));
  }
}

/** Сохранение одного игрока. Кто он, сервер не знает: только отпечаток личного кода. */
export class Vault extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS pieces (n INTEGER PRIMARY KEY, data BLOB NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS head (one INTEGER PRIMARY KEY, rev INTEGER NOT NULL, at INTEGER NOT NULL)");
  }

  async fetch(request) {
    const sql = this.ctx.storage.sql;
    if (request.method === "DELETE") {
      this.ctx.storage.transactionSync(() => { sql.exec("DELETE FROM pieces"); sql.exec("DELETE FROM head"); });
      return json({ ok: true });
    }
    const body = request.method === "PUT" ? new Uint8Array(await request.arrayBuffer()) : null;
    const head = sql.exec("SELECT rev, at FROM head").toArray()[0] || { rev: 0, at: 0 };
    if (!body) {
      if (!head.rev) return json({ error: "empty" }, 404);
      if (new URL(request.url).searchParams.has("head")) return json(head);
      const parts = sql.exec("SELECT data FROM pieces ORDER BY n").toArray().map((r) => r.data);
      return new Response(new Blob(parts).stream(), { headers: { "x-rev": String(head.rev), "x-at": String(head.at), "content-type": "application/octet-stream", "cache-control": "no-store" } });
    }
    if (!body.length || body.length > SAVE) return json({ error: "big" }, 413);
    // На другом телефоне успели сохранить новее: решает игрок, а не мы.
    if (Number(request.headers.get("x-rev") || 0) !== head.rev && request.headers.get("x-force") !== "1") return json({ error: "newer", ...head }, 409);
    if (Date.now() - head.at < 3000) return json({ error: "fast" }, 429);
    const next = { rev: head.rev + 1, at: Date.now() };
    this.ctx.storage.transactionSync(() => {
      sql.exec("DELETE FROM pieces");
      for (let i = 0; i * PIECE < body.length; i++) sql.exec("INSERT INTO pieces VALUES (?, ?)", i, body.slice(i * PIECE, (i + 1) * PIECE));
      sql.exec("INSERT OR REPLACE INTO head VALUES (1, ?, ?)", next.rev, next.at);
    });
    return json(next);
  }
}
