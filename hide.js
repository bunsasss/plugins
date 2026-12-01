// @description Hides people you pick from your client: messages, members, DMs, typing, voice, reactions
// @version 0.4.5
// @author you
// @permissions gateway discord messages
"use strict";

// Design note: this plugin never leaves a half-edited payload behind. Every
// surface is either dropped whole or filtered as a list, and the member list is
// rewritten through a shadow of Discord's own index space so its ops keep
// pointing at the right row. Anything unexpected is handed back untouched.

const LIST = "hidden";
const DMS = "dms";
const MAX_GONE = 4000;
const MAX_LISTS = 48;

const { gateway, storage, log, ui } = phoenix;
const hidden = new Map();
const hiddenDms = new Set();
const gone = new Set();
const goneOrder = [];
const reported = new Set();
const lists = new Map();
let me = null;
let page = null;
let profileTab = null;

// Temporary self-report. Everything in here is observation only, and it is
// written to the plugin's own storage so it can be read off disk without
// opening a console.
const diag = {
  v: "0.4.5",
  at: "",
  platform: "",
  gatewayNames: [],
  hooked: [],
  missing: [],
  responseErr: [],
  responseCount: 0,
  paths: [],
  msgSamples: [],
  msgDrops: 0,
  restSeen: 0,
  restDrops: 0,
  erased: {
    queued: 0, dispatched: 0, refused: 0, noApi: 0, errors: [], sweeps: 0, total: 0,
    before: 0, after: 0, rooms: 0, dmsLeft: 0, friends: 0, friendsLeft: 0, log: [],
  },
  local: { api: false, ok: 0, no: 0, threw: 0, errors: [] },
  cache: { tables: [], counts: {}, keys: [], errs: [] },
  api: { rooms: "", names: "", guilds: "" },
  entry: {},
  state: {},
};

function saveDiag() {
  diag.state = {
    enabled: !!settings.enabled,
    hidden: [...hidden.keys()],
    dms: [...hiddenDms],
    self: me,
    lists: lists.size,
  };
  try {
    storage.set("diag", diag);
  } catch (err) {
    log.warn(`saving the report: ${err}`);
  }
}

const pathHits = new Map();

function notePath(res) {
  const key = `${idText(res.method)} ${idText(res.path).split("?")[0]} -> ${res.status}`;
  pathHits.set(key, (pathHits.get(key) ?? 0) + 1);
  diag.paths = [...pathHits.entries()].slice(0, 40).map(([one, count]) => `${one}  x${count}`);
}

const settings = phoenix.settings.define({
  enabled: { type: "switch", title: "Hiding is on", default: true },
  query: {
    type: "text",
    title: "Hide someone",
    description:
      "Type part of a name, or paste a user ID or profile link, then press go on the keyboard. Names that start with what you typed open right away. You can also hide from their profile or from a message's menu.",
    onChange(value) {
      const direct = directId(value);
      if (direct) {
        add(direct, direct);
        return;
      }
      if (idText(value).trim()) search().catch((err) => log.warn(`search: ${err}`));
    },
  },
  search: { type: "button", title: "Search that name again", onPress: search },
  manage: { type: "button", title: "Who is hidden", onPress: manage },
  memberList: {
    type: "switch",
    title: "Member list",
    description:
      "Gives up on a list whose rows do not line up, so the bar stays correct and refills on the next sync.",
    default: true,
  },
  mentions: {
    type: "switch",
    title: "@mentions",
    description: "Their mention in someone else's message reads as @hidden",
    default: true,
  },
  erase: {
    type: "button",
    title: "Clear what this device stored",
    description: "Runs on its own when you hide someone. Use it again after a server sync brings their rows back.",
    onPress: () => {
      sweepAll().catch((err) => log.warn(`sweep: ${err}`));
    },
  },
  debug: { type: "button", title: "Copy what this build exposes", onPress: logBuild },
});

function readStore() {
  const saved = storage.get(LIST);
  if (Array.isArray(saved)) {
    for (const row of saved) if (row && row.id) hidden.set(String(row.id), row);
  }
  const dms = storage.get(DMS);
  if (Array.isArray(dms)) for (const id of dms) hiddenDms.add(String(id));
}

function writeStore() {
  try {
    storage.set(LIST, [...hidden.values()]);
    storage.set(DMS, [...hiddenDms]);
  } catch (err) {
    log.warn(`saving the list: ${err}`);
  }
}

function active() {
  return !!settings.enabled && hidden.size > 0;
}

function isHidden(id) {
  if (id === null || id === undefined || id === "") return false;
  const text = String(id);
  if (me && text === me) return false;
  return hidden.has(text);
}

function idText(value) {
  return value === null || value === undefined ? "" : String(value);
}

function looksLikeUser(node) {
  return node.username !== undefined || node.global_name !== undefined ||
    node.discriminator !== undefined;
}

// Arrays and fields that always hold people, so a bare `id` inside one of them
// is a user id rather than a message, channel, or guild id.
const USER_FIELDS = ["recipients", "users", "mentions", "friends", "members", "callers"];

// The person a payload stands for, read only from fields that always name a
// user. Bare `id` counts just on user-shaped objects, never on a message,
// channel, or guild.
function userIdOf(node) {
  if (!node || typeof node !== "object" || Array.isArray(node)) return "";
  const nested = node.author?.id ?? node.user?.id ?? node.member?.user?.id ??
    node.recipient?.id ?? node.target_user?.id ?? node.sender?.id ?? node.voice_state?.user_id;
  if (nested) return idText(nested);
  const flat = node.user_id ?? node.author_id ?? node.recipient_id ?? node.sender_id ??
    node.inviter_id ?? node.added_by ?? node.used_by ?? node.speaker_id;
  if (flat) return idText(flat);
  return looksLikeUser(node) ? idText(node.id) : "";
}

// Same, but allowed to trust a bare `id` because `key` says this node is a person.
function personId(node, key) {
  const direct = userIdOf(node);
  if (direct) return direct;
  if (node && typeof node === "object" && USER_FIELDS.includes(key) && node.id) return String(node.id);
  return "";
}

function rememberMessage(id) {
  const text = idText(id);
  if (!text || gone.has(text)) return;
  gone.add(text);
  goneOrder.push(text);
  if (goneOrder.length > MAX_GONE) gone.delete(goneOrder.shift());
}

function rememberDm(id) {
  const text = idText(id);
  if (!text || hiddenDms.has(text)) return;
  hiddenDms.add(text);
  writeStore();
}

function isInHiddenDm(node) {
  return hiddenDms.has(idText(node?.channel_id));
}

// A DM's other people. Phoenix caches a DM as `recipient_ids` and frequently
// leaves `recipients` empty, so reading only the objects misses every one of
// them. This is the shape the client hands plugins, not a guess at Discord's.
function dmPeers(channel) {
  const out = [];
  if (!channel || typeof channel !== "object") return out;
  for (const user of channel.recipients ?? []) {
    const id = personId(user, "recipients") || idText(user?.id ?? user);
    if (id) out.push(id);
  }
  for (const id of channel.recipient_ids ?? []) if (idText(id)) out.push(idText(id));
  if (idText(channel.recipient_id)) out.push(idText(channel.recipient_id));
  return out;
}

// Which hidden people each DM was pinned for, so un-hiding frees it again.
const dmPeersKnown = new Map();

function noteDmPeers(channelId, peers) {
  const text = idText(channelId);
  if (!text) return false;
  const mine = [...new Set(peers.filter(isHidden))];
  if (!mine.length) return false;
  const set = dmPeersKnown.get(text) ?? new Set();
  for (const peer of mine) set.add(peer);
  dmPeersKnown.set(text, set);
  rememberDm(text);
  return true;
}

function freeDm(channelId, userId) {
  const text = idText(channelId);
  const set = dmPeersKnown.get(text);
  if (!set) return false;
  set.delete(idText(userId));
  if (set.size) return false;
  dmPeersKnown.delete(text);
  if (hiddenDms.delete(text)) {
    writeStore();
    return true;
  }
  return false;
}

function blankMentions(text) {
  if (!settings.mentions || text.indexOf("<@") < 0) return text;
  return text.replace(/<@!?(\d{15,25})>/g, (whole, id) => (isHidden(id) ? "@hidden" : whole));
}

// Removes entries standing for a hidden person from an array, in place. Nothing
// else in the surviving records is touched.
function filterRecords(list, key) {
  if (!Array.isArray(list)) return false;
  let removed = false;
  for (let i = list.length - 1; i >= 0; i--) {
    if (isHidden(personId(list[i], key))) {
      list.splice(i, 1);
      removed = true;
    }
  }
  return removed;
}

function filterIds(list) {
  if (!Array.isArray(list)) return false;
  let removed = false;
  for (let i = list.length - 1; i >= 0; i--) {
    if (isHidden(list[i])) {
      list.splice(i, 1);
      removed = true;
    }
  }
  return removed;
}

// ---- the member bar -------------------------------------------------------
// Discord drives it with ops whose `index` counts rows in its own list, group
// headers included. Deleting a row would shift every later index, so we mirror
// the server's list and translate into ours instead. If a payload ever fails to
// line up, the whole thing goes back untouched and tracking restarts at SYNC.

function listKey(payload) {
  const guild = idText(payload.guild_id);
  const id = idText(payload.id);
  return guild && id ? `${guild}/${id}` : "";
}

// "" for a row that is not a person (group headers and anything else), the user
// id for a member row, null when the row is too strange to read.
function rowUserId(item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  if (item.group) return "";
  if (item.member === undefined) return "";
  const member = item.member;
  if (!member || typeof member !== "object") return null;
  const id = member.user?.id;
  return id ? String(id) : "";
}

function hiddenBefore(ids, index) {
  let count = 0;
  for (let i = 0; i < index && i < ids.length; i++) if (isHidden(ids[i])) count += 1;
  return count;
}

function hidesAnyone(ids) {
  for (const id of ids) if (isHidden(id)) return true;
  return false;
}

function memberListUpdate(payload) {
  const key = listKey(payload);
  const ops = Array.isArray(payload.ops) ? payload.ops : null;
  if (!key || !ops || ops.length === 0) return;
  const tracked = lists.get(key);
  let ids = tracked ? tracked.slice() : null;
  const out = [];
  let dirty = false;
  // Either nothing in this list is hidden, so our indexes are Discord's, or
  // every index-carrying op gets translated. An op we cannot place is dropped,
  // never forwarded with a stale index, and a list we cannot follow at all is
  // handed back whole until its next sync.
  const forward = (op) => {
    out.push(op);
  };
  const abandon = () => {
    lists.delete(key);
    return;
  };
  for (const op of ops) {
    if (!op || typeof op !== "object") return abandon();
    const kind = idText(op.op).toUpperCase();
    const index = typeof op.index === "number" && op.index >= 0 ? op.index : null;
    if (kind === "SYNC") {
      const items = Array.isArray(op.items) ? op.items : null;
      if (!items) return abandon();
      const fresh = items.map(rowUserId);
      if (fresh.some((id) => id === null)) return abandon();
      ids = fresh;
      if (!settings.memberList || !hidesAnyone(fresh)) {
        forward(op);
        continue;
      }
      const kept = [];
      for (let i = 0; i < items.length; i++) if (!isHidden(fresh[i])) kept.push(items[i]);
      out.push({ ...op, items: kept });
      dirty = true;
      continue;
    }
    if (kind === "COUNT" || kind === "INVALIDATE" || kind === "" || !ids) {
      forward(op);
      continue;
    }
    if (!settings.memberList || !hidesAnyone(ids)) {
      forward(op);
      continue;
    }
    if (index === null || index > ids.length) return abandon();
    if (kind === "INSERT") {
      const who = rowUserId(op.item);
      if (who === null) return abandon();
      ids.splice(index, 0, who);
      if (isHidden(who)) {
        dirty = true;
        continue;
      }
      out.push({ ...op, index: index - hiddenBefore(ids, index) });
      dirty = true;
      continue;
    }
    if (index >= ids.length) return abandon();
    const who = ids[index];
    if (kind === "UPDATE") {
      const target = rowUserId(op.item);
      if (target === null) return abandon();
      ids[index] = target;
      if (isHidden(who) || isHidden(target)) {
        dirty = true;
        continue;
      }
      out.push({ ...op, index: index - hiddenBefore(ids, index) });
      dirty = true;
      continue;
    }
    if (kind === "REMOVE") {
      ids.splice(index, 1);
      if (isHidden(who)) {
        dirty = true;
        continue;
      }
      out.push({ ...op, index: index - hiddenBefore(ids, index) });
      dirty = true;
      continue;
    }
    // A reorder or an op from a newer client: dropping it only costs movement.
    dirty = true;
    log.debug(`member list ${key}: dropped ${kind}`);
  }
  if (lists.size > MAX_LISTS) lists.clear();
  lists.set(key, ids ?? []);
  if (dirty) {
    payload.ops = out;
    log.debug(`member list ${key}: ${ops.length} ops in, ${out.length} out`);
  }
  return;
}

// ---- event handlers -------------------------------------------------------
// Each one either drops the whole event or filters a list. Nothing is ever
// edited into an incomplete record.

function dropTheirs(payload) {
  if (!active()) return;
  if (isInHiddenDm(payload)) return false;
  if (isHidden(userIdOf(payload))) return false;
  return;
}

function messageEvent(payload) {
  if (!payload || typeof payload !== "object") return;
  if (diag.msgSamples.length < 6) {
    diag.msgSamples.push({
      keys: Object.keys(payload).slice(0, 24),
      who: userIdOf(payload),
      hid: isHidden(userIdOf(payload)),
      dm: hiddenDms.has(idText(payload.channel_id)),
      hasAuthor: payload.author !== undefined,
    });
    saveDiag();
  }
  if (!active()) return;
  const id = userIdOf(payload);
  if (gone.has(idText(payload.id)) || isHidden(id) || isInHiddenDm(payload)) {
    rememberMessage(payload.id);
    deliver("messageDelete", {
      id: payload.id, channel_id: payload.channel_id, guild_id: payload.guild_id,
    }, true);
    diag.msgDrops += 1;
    if (diag.msgDrops % 8 === 0) saveDiag();
    return false;
  }
  let touched = false;
  if (typeof payload.content === "string") {
    const text = blankMentions(payload.content);
    if (text !== payload.content) {
      payload.content = text;
      touched = true;
    }
  }
  if (filterRecords(payload.mentions, "mentions")) touched = true;
  if (payload.call && filterIds(payload.call.participants)) touched = true;
  if (isHidden(userIdOf(payload.referenced_message))) {
    payload.referenced_message = null;
    payload.replied_user = false;
    touched = true;
  }
  if (isHidden(idText(payload.interaction?.user?.id))) {
    payload.interaction = null;
    touched = true;
  }
  if (touched) log.debug(`cleaned a message from ${idText(payload.author?.id)}`);
  return;
}

function filterGuildVoice(payload) {
  if (!active() || !payload || typeof payload !== "object") return;
  if (filterRecords(payload.voice_states, "voice_states")) log.debug("filtered a guild's voice states");
  if (Array.isArray(payload.channels)) {
    for (const channel of payload.channels) {
      if (channel && filterIds(channel.voice_member_ids)) log.debug("filtered a channel's voice ids");
    }
  }
  return;
}

function filterMemberArray(payload, key) {
  if (!active() || !Array.isArray(payload?.[key])) return;
  filterRecords(payload[key], key);
  return;
}

function presencesReplace(payload) {
  if (!active() || !Array.isArray(payload)) return;
  filterRecords(payload, "users");
  return;
}

function relationshipEvent(payload) {
  if (!active() || !payload || typeof payload !== "object") return;
  if (isHidden(userIdOf(payload))) return false;
  return;
}

function isSelf(id) {
  return !!me && idText(id) === me;
}

function channelEvent(payload) {
  if (!active() || !payload || typeof payload !== "object") return;
  // A 1:1 room belongs to the hidden person, so it can go. A group DM holds other
  // people's conversation too: there only their own messages are dropped.
  if (payload.type !== 1) return;
  if (noteDmPeers(payload.id, dmPeers(payload))) return false;
  return;
}

function readySupplemental(payload) {
  if (!active() || !payload || typeof payload !== "object") return;
  const block = (node) => {
    if (!node || typeof node !== "object") return;
    filterRecords(node.users, "users");
    filterRecords(node.members, "members");
    filterRecords(node.presences, "users");
    filterRecords(node.relationships, "users");
    filterRecords(node.read_state?.mentions, "mentions");
    if (Array.isArray(node.private_channels)) {
      const kept = [];
      for (const channel of node.private_channels) {
        const mine = channel?.type === 1;
        if (mine && (hiddenDms.has(idText(channel.id)) || noteDmPeers(channel.id, dmPeers(channel)))) {
          continue;
        }
        kept.push(channel);
      }
      if (kept.length !== node.private_channels.length) node.private_channels = kept;
    }
  };
  block(payload);
  block(payload.merged_presences);
  for (const guild of payload.guilds ?? []) block(guild);
  filterRecords(payload.voice_states, "voice_states");
  return;
}

// READY is where the friend rows and DM rooms first land in the client's store, so
// the same filters run on it. This handler may only edit in place: returning false
// would drop the payload and take the whole session down with it.
function readyEvent(payload) {
  setMe(payload?.user?.id);
  lists.clear();
  readySupplemental(payload);
  return;
}

const HANDLERS = {
  ready: readyEvent,
  messageCreate: messageEvent,
  messageUpdate: messageEvent,
  messageAck: dropTheirs,
  messageAcknowledgement: dropTheirs,
  messageReactionAdd: dropTheirs,
  messageReactionRemove: dropTheirs,
  typingStart: dropTheirs,
  presenceUpdate: dropTheirs,
  voiceStateUpdate: dropTheirs,
  guildMemberAdd: dropTheirs,
  guildMemberUpdate: dropTheirs,
  guildMemberRemove: dropTheirs,
  relationshipAdd: relationshipEvent,
  relationshipUpdate: relationshipEvent,
  channelCreate: channelEvent,
  channelUpdate: channelEvent,
  guildMemberListUpdate: (payload) => {
    if (!active()) {
      lists.clear();
      return;
    }
    memberListUpdate(payload);
  },
  guildMembersChunk: (payload) => filterMemberArray(payload, "members"),
  presencesReplace,
  initialGuild: filterGuildVoice,
  guildCreate: filterGuildVoice,
  readySupplemental,
};

// ---- REST -----------------------------------------------------------------

function rewriteMessageList(list) {
  if (!Array.isArray(list)) return false;
  diag.restSeen += 1;
  const kept = [];
  let dirty = false;
  for (const message of list) {
    if (!message || typeof message !== "object") {
      kept.push(message);
      continue;
    }
    if (isHidden(userIdOf(message)) || hiddenDms.has(idText(message.channel_id))) {
      rememberMessage(message.id);
      diag.restDrops += 1;
      // The row is still in the app's store, so it comes back on the next open.
      deleteLocally(message.channel_id, message.id);
      dirty = true;
      continue;
    }
    if (typeof message.content === "string") {
      const text = blankMentions(message.content);
      if (text !== message.content) {
        message.content = text;
        dirty = true;
      }
    }
    if (filterRecords(message.mentions, "mentions")) dirty = true;
    if (message.call && filterIds(message.call.participants)) dirty = true;
    if (isHidden(userIdOf(message.referenced_message))) {
      message.referenced_message = null;
      dirty = true;
    }
    kept.push(message);
  }
  if (dirty) replaceInPlace(list, kept);
  return dirty;
}

function replaceInPlace(list, kept) {
  list.length = kept.length;
  for (let i = 0; i < kept.length; i++) list[i] = kept[i];
}

function rewriteDmList(body) {
  if (!Array.isArray(body)) return false;
  let dirty = false;
  for (let i = body.length - 1; i >= 0; i--) {
    const channel = body[i];
    if (!channel || channel.type !== 1) continue;
    if (hiddenDms.has(idText(channel.id)) || noteDmPeers(channel.id, dmPeers(channel))) {
      body.splice(i, 1);
      dirty = true;
    }
  }
  return dirty;
}

function rewriteAck(body) {
  if (!body || typeof body !== "object") return false;
  let dirty = false;
  if (filterIds(body.user_ids)) dirty = true;
  if (filterRecords(body.mentions, "mentions")) dirty = true;
  return dirty;
}

function rewriteVoice(body) {
  if (!body || typeof body !== "object") return false;
  if (Array.isArray(body)) return rewriteRecords(body, "users");
  let dirty = false;
  if (filterRecords(body.voice_states, "voice_states")) dirty = true;
  if (filterIds(body.channel?.voice_member_ids)) dirty = true;
  if (body.call && filterIds(body.call.participants)) dirty = true;
  if (Array.isArray(body.participants)) {
    if (filterRecords(body.participants, "users")) dirty = true;
  }
  return dirty;
}

function rewriteRecords(list, key) {
  if (!Array.isArray(list)) return false;
  let dirty = false;
  for (let i = list.length - 1; i >= 0; i--) {
    if (isHidden(personId(list[i], key ?? "users"))) {
      list.splice(i, 1);
      dirty = true;
    }
  }
  return dirty;
}

function rewriteSearch(body) {
  if (!body || typeof body !== "object") return false;
  let dirty = false;
  if (Array.isArray(body.messages)) {
    for (const group of body.messages) {
      if (Array.isArray(group)) dirty = rewriteMessageList(group) || dirty;
      else if (group && Array.isArray(group.message)) {
        if (isHidden(userIdOf(group.message))) {
          group.message = null;
          dirty = true;
        }
      }
    }
  }
  if (Array.isArray(body.analytics)) dirty = dirty || body.analytics.length === 0;
  return dirty;
}

const RESPONSES = [
  { filter: { pathPrefix: "/channels/", pathSuffix: "/messages" }, run: (body) => rewriteMessageList(body) },
  { filter: { pathPrefix: "/channels/", pathIncludes: "/messages/search" }, run: (body) => rewriteMessageList(body) },
  { filter: { pathPrefix: "/channels/", pathIncludes: "/ack" }, run: rewriteAck },
  {
    filter: { pathPrefix: "/users/@me/channels" },
    run: (body) => rewriteDmList(body),
  },
  { filter: { pathPrefix: "/users/@me/relationships" }, run: (body) => rewriteRecords(body, "users") },
  {
    filter: { pathPrefix: "/guilds/", pathIncludes: "/members" },
    run: (body, path) => (path.includes("/members/search") ? false : rewriteRecords(body, "members")),
  },
  { filter: { pathPrefix: "/guilds/", pathIncludes: "/voice" }, run: (body) => rewriteVoice(body) },
  { filter: { pathPrefix: "/calls/" }, run: (body) => rewriteVoice(body) },
  { filter: { pathPrefix: "/search/" }, run: (body) => rewriteSearch(body) },
  { filter: { pathPrefix: "/channels/", pathIncludes: "/call" }, run: (body) => rewriteVoice(body) },
];

function rewriteResponse(res) {
  notePath(res);
  diag.responseCount += 1;
  if (diag.responseCount % 8 === 0) saveDiag();
  if (!active() || res.status < 200 || res.status >= 300) return;
  // `res.path` keeps the query string, which a suffix match must not see: Discord
  // asks for `/channels/123/messages?limit=50`, and `/messages` there is not at the
  // end. `pathIncludes` still runs on the full path, the way Rust checks it.
  const full = idText(res.path);
  const path = full.split("?")[0];
  let body;
  try {
    body = res.json();
  } catch {
    return;
  }
  if (!body || typeof body !== "object") return;
  for (const entry of RESPONSES) {
    const filter = entry.filter;
    if (filter.pathPrefix && !path.startsWith(filter.pathPrefix)) continue;
    if (filter.pathSuffix && !path.endsWith(filter.pathSuffix)) continue;
    if (filter.pathIncludes && !full.includes(filter.pathIncludes)) continue;
    let dirty = false;
    try {
      dirty = entry.run(body, path);
    } catch (err) {
      log.warn(`rewriting ${path}: ${err}`);
      return;
    }
    // A page that did not change is not the end of the road: a path can match
    // more than one shape, and each one only ever removes entries.
    if (dirty) {
      saveDiag();
      return { body: JSON.stringify(body) };
    }
  }
  return;
}

// ---- the list itself ------------------------------------------------------

function directId(value) {
  const text = idText(value).trim();
  const link = text.match(/users\/(\d{15,25})/);
  if (link) return link[1];
  return /^\d{15,25}$/.test(text) ? text : null;
}

// A pressed profile button has to change the button, or the press reads as doing
// nothing. `update` re-runs the tab's render; older builds only have the first page.
function refreshProfileTab() {
  try {
    profileTab?.update?.();
  } catch (err) {
    log.warn(`profile tab refresh: ${err}`);
  }
}

function add(id, name) {
  const text = idText(id);
  if (me && text === me) {
    ui.toast("That's your own account, so it's refused");
    return false;
  }
  const given = idText(name) && idText(name) !== text ? idText(name) : "";
  if (hidden.has(text)) {
    ui.toast(`${hidden.get(text)?.name || given || text} is already hidden`);
    return true;
  }
  hidden.set(text, { id: text, name: given || text, added: Date.now() });
  writeStore();
  ui.toast(`Hiding ${given || text}`);
  log.info(`hidden ${given || text} (${text})`);
  refreshProfileTab();
  // Everything after this is this device's own history, not Discord's.
  roomsOf(text).catch((err) => log.warn(`pinning their DMs: ${err}`));
  eraseCached(text)
    .then((erased) => {
      if (erased) ui.toast(`${erased} of their rows this device had are gone`);
    })
    .catch((err) => log.warn(`erasing their rows: ${err}`));
  if (!given) {
    cachedName(text)
      .then((found) => {
        const row = hidden.get(text);
        if (!row || !found || row.name !== text) return;
        row.name = found;
        writeStore();
        refreshProfileTab();
        ui.toast(`${text} is ${found}`);
      })
      .catch(() => {});
  }
  return true;
}

function remove(id) {
  const text = idText(id);
  const row = hidden.get(text);
  hidden.delete(text);
  lists.clear();
  for (const [channel, peers] of dmPeersKnown) {
    if (![...peers].some(isHidden)) {
      dmPeersKnown.delete(channel);
      hiddenDms.delete(channel);
    }
  }
  if (!hidden.size) {
    hiddenDms.clear();
    dmPeersKnown.clear();
  }
  syncDmsFromCache(text, false).catch((err) => log.warn(`freeing their DMs: ${err}`));
  writeStore();
  ui.toast(`Showing ${row?.name || text} again on the next reload`);
  log.info(`unhid ${row?.name || text} (${text})`);
  refreshProfileTab();
}

// ---- name search ----------------------------------------------------------

const CACHE_TEXT = "CAST(v AS TEXT)";
const cacheAt = (path) => `json_extract(${CACHE_TEXT}, '$.${path}')`;
const unpad = (id) => idText(id).replace(/^0+/, "");

async function cacheRows(sql, ...args) {
  try {
    return (await phoenix.stores.sql(sql, ...args)) ?? [];
  } catch (err) {
    // Only the shape of the failure lands here, never a row: without this a cache the
    // app will not open looks exactly like a cache with nothing in it.
    if (diag.cache.errs.length < 6) diag.cache.errs.push(`${String(err).slice(0, 120)}`);
    log.warn(`search: ${err}`);
    return [];
  }
}

// Does this build's cache hold anything at all, and what do its keys look like? Every
// cache-backed feature (name search, DM pinning, the sweep) reads the padding and the
// table set from this, so one load tells us whether they are dead or just empty.
const CACHE_TABLES = ["users", "members", "channels", "messages", "relationships", "guilds"];
async function probeCache() {
  if (!phoenix.stores) {
    diag.cache.errs.push("no stores on this build");
    return diag.cache;
  }
  const tables = await cacheRows(`SELECT name FROM sqlite_master WHERE type = 'table'`);
  diag.cache.tables = [...new Set(tables.map((row) => idText(row?.name)))].filter(Boolean).slice(0, 60);
  const counts = {};
  for (const table of CACHE_TABLES) {
    if (diag.cache.tables.length && !diag.cache.tables.includes(table)) {
      counts[table] = -1;
      continue;
    }
    const rows = await cacheRows(`SELECT count(*) AS c FROM ${table}`);
    counts[table] = Number(rows?.[0]?.c ?? -1);
  }
  diag.cache.counts = counts;
  // Digit-masked key shapes: enough to see the padding, no real id written to disk.
  const keys = await cacheRows(`SELECT CAST(k AS TEXT) AS k FROM users LIMIT 3`);
  diag.cache.keys = (keys ?? []).map((row) => idText(row?.k).replace(/\d/g, "0")).filter(Boolean).slice(0, 3);
  saveDiag();
  return diag.cache;
}

// Read a person's name without the cache: a pasted ID has to turn into a name on a
// phone whose cache is empty, or the list reads like a pile of digits.
async function apiUser(id) {
  const text = idText(id);
  if (!text || !phoenix.discord?.get) return null;
  try {
    const res = await phoenix.discord.get(`/users/${text}`);
    if (!res?.ok) {
      diag.api.names = `users ${res?.status ?? "?"}`;
      return null;
    }
    const user = res.json?.();
    return user?.id ? { id: String(user.id), name: user.global_name || user.username || text } : null;
  } catch (err) {
    diag.api.names = `users: ${String(err).slice(0, 60)}`;
    return null;
  }
}

// The DM rooms of a person, from the endpoint the app itself uses. On a phone with an
// empty cache this is the only way to learn a room exists before it is opened.
async function apiRooms(id) {
  const text = idText(id);
  if (!text || !phoenix.discord?.get) return 0;
  try {
    const res = await phoenix.discord.get("/users/@me/channels");
    if (!res?.ok) {
      diag.api.rooms = `channels ${res?.status ?? "?"}`;
      return 0;
    }
    const list = res.json?.();
    let found = 0;
    for (const channel of Array.isArray(list) ? list : []) {
      if (channel?.type === 1 && dmPeers(channel).includes(text)) found += 1;
    }
    // Same filter the response hook uses: it pins every room of a hidden person.
    rewriteDmList(list);
    diag.api.rooms = `rooms ${found}`;
    return found;
  } catch (err) {
    diag.api.rooms = `channels: ${String(err).slice(0, 60)}`;
    return 0;
  }
}

// Which servers the account is in, without the cache, for the live name search.
async function apiGuilds() {
  if (!phoenix.discord?.get) return [];
  try {
    const res = await phoenix.discord.get("/users/@me/guilds");
    if (!res?.ok) {
      diag.api.guilds = `guilds ${res?.status ?? "?"}`;
      return [];
    }
    const list = res.json?.();
    const out = new Map();
    for (const guild of Array.isArray(list) ? list : []) {
      if (guild?.id) out.set(String(guild.id), String(guild.name || guild.id).slice(0, 40));
    }
    diag.api.guilds = `${out.size} from the api`;
    return [...out.entries()];
  } catch (err) {
    diag.api.guilds = `guilds: ${String(err).slice(0, 60)}`;
    return [];
  }
}

// A person added by pasted ID would otherwise sit on the list as 19 digits, which
// reads like nothing happened. Phoenix's cache usually knows the name already.
async function cachedName(id) {
  const rows = await cacheRows(
    `SELECT ${cacheAt("username")} AS username, ` +
      `COALESCE(NULLIF(${cacheAt("global_name")}, ''), ${cacheAt("username")}) AS name ` +
      `FROM users WHERE CAST(k AS TEXT) IN (?, ?)`,
    idText(id).padStart(20, "0"), idText(id)
  );
  const row = rows?.[0];
  if (row?.name || row?.username) return row.name || row.username;
  const viaApi = await apiUser(id);
  return viaApi?.name || "";
}

// The DM sidebar is drawn from Phoenix's own cache, which no filter above ever
// sees, so the channel ids of a person's DMs are read out of it and pinned the
// moment they are hidden. `stores` is read-only, so nothing here rewrites the
// cache; it only feeds the live filters.
async function syncDmsFromCache(id, hide) {
  const text = idText(id);
  if (!text || !phoenix.stores) return 0;
  const rows = await cacheRows(
    `SELECT ${CACHE_TEXT} AS v FROM channels WHERE instr(${CACHE_TEXT}, ?) > 0`,
    `"${text}"`
  );
  let touched = 0;
  for (const row of rows ?? []) {
    let channel;
    try {
      channel = JSON.parse(idText(row?.v));
    } catch {
      continue;
    }
    if (channel?.type !== 1) continue;
    const peers = dmPeers(channel);
    if (!peers.includes(text)) continue;
    if (hide ? noteDmPeers(channel.id, peers) : freeDm(channel.id, text)) touched += 1;
  }
  diag.dmsSynced = (diag.dmsSynced ?? 0) + touched;
  saveDiag();
  return touched;
}

// An earlier build pinned group rooms too. Those rows go back the first time the
// plugin loads, so a chat with other people is never missing over one person.
async function freePinnedGroups() {
  let freed = 0;
  for (const id of [...hiddenDms]) {
    const rows = await cacheRows(
      `SELECT ${CACHE_TEXT} AS v FROM channels WHERE instr(${CACHE_TEXT}, ?) > 0`,
      `"${id}"`
    );
    for (const row of rows ?? []) {
      let channel;
      try {
        channel = JSON.parse(idText(row?.v));
      } catch {
        continue;
      }
      if (idText(channel?.id) !== idText(id) || channel?.type !== 3) continue;
      hiddenDms.delete(id);
      dmPeersKnown.delete(id);
      freed += 1;
    }
  }
  if (freed) {
    writeStore();
    log.info(`gave back ${freed} group chats`);
  }
  return freed;
}

// ---- erasing what the cache already drew ----------------------------------
// Dropping a gateway event only hides the copy in flight: the app keeps its own
// rows and paints from them, so old messages and the DM row stay. Two writes are
// tried for every row, because only one of them is observable from here:
// `phoenix.messages.deleteLocal`, which is the plugin API for taking a row out of
// the client's store, and the client's own MESSAGE_DELETE handler, fed through
// `enqueue`. The sweep then re-reads the cache and records how many rows are
// left, so what actually happened lands in the report instead of in a guess.
// Nothing is written to Discord, and un-hiding needs no undo: the server simply
// sends the messages again when you scroll.

const ERASE_LIMIT = 400;
const ERASE_BATCH = 12;
let hookDepth = 0;

async function cachedCount(id) {
  const rows = await cacheRows(
    `SELECT count(*) AS c FROM messages WHERE ${cacheAt("author.id")} = ?`, idText(id)
  );
  return Number(rows?.[0]?.c ?? 0);
}

// `table` is always one of the literals this file passes, never a value from Discord.
async function countRows(table, id) {
  const rows = await cacheRows(
    `SELECT count(*) AS c FROM ${table} WHERE instr(${CACHE_TEXT}, ?) > 0`, `"${id}"`
  );
  return Number(rows?.[0]?.c ?? 0);
}

// Returns "ok", "no", "error" or "no-api"; every branch is counted.
function deleteLocally(channelId, id) {
  const api = phoenix.messages;
  diag.local.api = typeof api?.deleteLocal === "function";
  if (!diag.local.api) return "no-api";
  try {
    if (api.deleteLocal(channelId, id)) {
      diag.local.ok += 1;
      return "ok";
    }
    diag.local.no += 1;
    return "no";
  } catch (err) {
    diag.local.threw += 1;
    if (diag.local.errors.length < 4) diag.local.errors.push(`deleteLocal: ${err}`);
    return "error";
  }
}

function deliver(event, payload, immediate) {
  const sig = gateway[event];
  if (!sig) {
    if (!diag.missing.includes(event)) diag.missing.push(event);
    return "no-handle";
  }
  if (immediate && hookDepth > 0 && phoenix.dispatch) {
    try {
      const accepted = phoenix.dispatch(sig, payload);
      if (accepted) {
        diag.erased.dispatched += 1;
        return "dispatched";
      }
      diag.erased.refused += 1;
    } catch (err) {
      diag.erased.errors.push(`dispatch ${event}: ${err}`);
    }
  }
  try {
    if (!phoenix.enqueue) {
      diag.erased.noApi += 1;
      return "no-api";
    }
    phoenix.enqueue(sig, payload);
    diag.erased.queued += 1;
    return "queued";
  } catch (err) {
    diag.erased.errors.push(`enqueue ${event}: ${err}`);
    return "error";
  }
}

async function eraseCached(id) {
  const text = idText(id);
  if (!text) return 0;
  const before = await cachedCount(text);
  const rows = await cacheRows(
    `SELECT json_extract(${CACHE_TEXT}, '$.id') AS id, ` +
      `json_extract(${CACHE_TEXT}, '$.channel_id') AS channel_id, ` +
      `json_extract(${CACHE_TEXT}, '$.guild_id') AS guild_id ` +
      `FROM messages WHERE ${cacheAt("author.id")} = ? LIMIT ${ERASE_LIMIT}`,
    text
  );
  let erased = 0;
  for (const row of rows ?? []) {
    if (!row?.id || !row?.channel_id) continue;
    deleteLocally(row.channel_id, row.id);
    if (deliver("messageDelete", {
      id: row.id, channel_id: row.channel_id, guild_id: row.guild_id,
    }, false) !== "no-api") erased += 1;
    if (erased % ERASE_BATCH === 0) await phoenix.sleep(40);
  }
  const channels = await cacheRows(
    `SELECT ${CACHE_TEXT} AS v FROM channels WHERE instr(${CACHE_TEXT}, ?) > 0`,
    `"${text}"`
  );
  let rooms = 0;
  for (const row of channels ?? []) {
    let channel;
    try {
      channel = JSON.parse(idText(row?.v));
    } catch {
      continue;
    }
    if (channel?.type !== 1) continue;
    if (!dmPeers(channel).includes(text)) continue;
    rooms += 1;
    deliver("channelDelete", { id: channel.id }, false);
    erased += 1;
  }
  // A friend row lives in the relationship store, so the only write that takes it
  // out is the client's own RELATIONSHIP_REMOVE. Nothing is sent to Discord.
  const friends = await countRows("relationships", text);
  if (friends) {
    deliver("relationshipRemove", { id: text, type: 1 }, false);
    erased += 1;
  }
  await phoenix.sleep(900);
  const dmsLeft = await countRows("channels", text);
  const friendsLeft = await countRows("relationships", text);
  diag.erased.sweeps += 1;
  diag.erased.total += erased;
  // A later sweep runs on an already-emptied cache, so the headline numbers are the
  // peaks and the "left" numbers only come from a sweep that actually found something.
  diag.erased.before = Math.max(diag.erased.before, before);
  diag.erased.rooms = Math.max(diag.erased.rooms, rooms);
  diag.erased.friends = Math.max(diag.erased.friends, friends);
  diag.erased.after = await cachedCount(text);
  if (rooms || friends) {
    diag.erased.dmsLeft = dmsLeft;
    diag.erased.friendsLeft = friendsLeft;
  }
  diag.erased.log.push([before, diag.erased.after, rooms, dmsLeft, friends, friendsLeft]);
  if (diag.erased.log.length > 8) diag.erased.log.shift();
  saveDiag();
  log.info(
    `erase ${text}: messages ${before}->${diag.erased.after}, rooms ${rooms}->${diag.erased.dmsLeft}, ` +
      `friend ${friends}->${diag.erased.friendsLeft}, local deletes ${diag.local.ok}`
  );
  return erased;
}

async function sweepAll() {
  let total = 0;
  for (const id of [...hidden.keys()]) total += await eraseCached(id);
  // The numbers belong in the log line eraseCached wrote; this only answers the question
  // the button was pressed with.
  ui.toast(
    total
      ? `${total} of their rows this device had are gone`
      : "This device has nothing stored of them"
  );
  return total;
}

let guildNames;
async function knownGuilds() {
  if (guildNames) return guildNames;
  const rows = await cacheRows(
    `SELECT CAST(k AS TEXT) AS id, COALESCE(${cacheAt("properties.name")}, ${cacheAt("name")}) AS name FROM guilds`
  );
  guildNames = new Map();
  for (const row of rows) {
    if (row.id && row.name) guildNames.set(unpad(row.id), String(row.name).slice(0, 40));
  }
  if (!guildNames.size) {
    for (const [id, name] of await apiGuilds()) guildNames.set(id, name);
  }
  return guildNames;
}

let friendIds;
async function knownFriends() {
  if (friendIds) return friendIds;
  const rows = await cacheRows(
    `SELECT ${cacheAt("user_id")} AS id, ${cacheAt("type")} AS type FROM relationships`
  );
  friendIds = new Set(rows.filter((row) => Number(row.type) === 1).map((row) => unpad(row.id)));
  return friendIds;
}

function personFrom(row, source, guild) {
  const id = unpad(row?.id);
  if (!/^\d{15,25}$/.test(id)) return null;
  const name = String(row.name || row.username || id).slice(0, 64);
  const tag = row.username && String(row.username).toLowerCase() !== name.toLowerCase() ? `@${row.username}` : "";
  return { id, name, tag, where: String(guild || source).slice(0, 40) };
}

function label(p) {
  return [p.name, p.tag, p.where].filter(Boolean).join("  ·  ");
}

// The cache holds every member of every server you are in, so a plain substring
// search returns strangers. Exact and prefix hits first, partial only as backup.
async function cacheMatches(key) {
  const [guilds, friends] = await Promise.all([knownGuilds(), knownFriends()]);
  const found = new Map();
  const eat = (rows, source) => {
    for (const row of rows) {
      const p = personFrom(row, source, guilds.get(unpad(row.guild)));
      if (!p || (me && p.id === String(me))) continue;
      const seen = found.get(p.id);
      if (!seen) found.set(p.id, friends.has(p.id) ? { ...p, where: "your friend" } : p);
      else if (seen.where === "cached" && friends.has(p.id)) seen.where = "your friend";
      else if (seen.where === "cached") seen.where = p.where;
    }
  };
  const name = `LOWER(COALESCE(NULLIF(${cacheAt("global_name")}, ''), ${cacheAt("username")}))`;
  const users = `SELECT CAST(k AS TEXT) AS id, ${cacheAt("username")} AS username, ` +
    `COALESCE(NULLIF(${cacheAt("global_name")}, ''), ${cacheAt("username")}) AS name FROM users`;
  const nick = `LOWER(${cacheAt("nick")})`;
  const members = `SELECT substr(CAST(k AS TEXT), 22) AS id, ${cacheAt("nick")} AS name, ` +
    `substr(CAST(k AS TEXT), 1, 20) AS guild FROM members`;
  const rounds = [
    [`${name} = ? OR ${name} LIKE ?`, `${nick} = ? OR ${nick} LIKE ?`, [key, `${key}%`]],
    [`${name} LIKE ?`, `${nick} LIKE ?`, [`%${key}%`]],
  ];
  for (const [byName, byNick, args] of rounds) {
    eat(await cacheRows(`${users} WHERE ${byName} LIMIT 40`, ...args), "cached");
    eat(await cacheRows(`${members} WHERE ${byNick} LIMIT 40`, ...args), "a server you share");
    if (found.size > 0) break;
  }
  return found;
}

async function pickPerson(people, title) {
  const picked = await ui.choose({ title, options: people.map(choiceLabel) });
  if (picked < 0) return false;
  const chosen = people[picked];
  if (!chosen) return false;
  add(chosen.id, chosen.name);
  return true;
}

async function liveSearch(query) {
  const guilds = [...(await knownGuilds()).entries()]
    .map(([id, name]) => ({ id, name }))
    .sort((a, b) => a.name.localeCompare(b.name));
  if (guilds.length === 0) {
    ui.toast("Nothing cached and no server to search: paste their ID, or use a message's menu");
    return;
  }
  const picked = await ui.choose({ title: "Search whose member list?", options: guilds.map((g) => g.name) });
  const guild = guilds[picked];
  if (!guild) return;
  let list;
  try {
    const res = await phoenix.discord.get(
      `/guilds/${guild.id}/members/search?limit=25&query=${encodeURIComponent(query)}`
    );
    if (!res.ok) {
      ui.toast(`Discord said ${res.status}`);
      return;
    }
    list = res.json();
  } catch (err) {
    log.warn(`member search: ${err}`);
    ui.toast("That search failed, check the console");
    return;
  }
  const people = [];
  for (const member of Array.isArray(list) ? list : []) {
    const p = personFrom(
      {
        id: member.user?.id,
        name: member.nick ?? member.user?.global_name ?? member.user?.username,
        username: member.user?.username,
      },
      "",
      guild.name
    );
    if (p && (!me || p.id !== String(me))) people.push(p);
  }
  if (people.length === 0) {
    ui.toast(`Nobody in ${guild.name} by that name`);
    return;
  }
  await pickPerson(people, `Members of ${guild.name}`);
}

// Ranked so the person you meant is at the top: the exact name you typed, then names
// starting with it, then your friends, then everybody else the cache happens to know.
function rankPeople(people, key) {
  const score = (p) => {
    const name = String(p.name).toLowerCase();
    if (name === key) return 0;
    if (name.startsWith(key)) return 1;
    if (String(p.tag).toLowerCase() === `@${key}`) return 1;
    if (p.where === "your friend") return 2;
    return 3;
  };
  return people.sort(
    (a, b) => score(a) - score(b) || String(a.name).localeCompare(String(b.name))
  );
}

function choiceLabel(p) {
  return label(p) + (hidden.has(p.id) ? "  ·  already hidden" : "");
}

async function searchAndAdd() {
  const query = idText(settings.query).trim();
  if (!query) {
    ui.toast("Type part of a name, or paste a user ID");
    return;
  }
  const direct = directId(query);
  if (direct) {
    add(direct, direct);
    return;
  }
  const key = query.toLowerCase().replace(/[%_[\]]/g, "").trim();
  if (!key) {
    ui.toast("Type some of their name");
    return;
  }
  const people = rankPeople([...(await cacheMatches(key)).values()], key);
  if (people.length === 0) {
    // An empty cache only says this device never drew that person. Keep going with the
    // same text instead of stopping at a list nobody can pick from.
    ui.toast(`Nobody cached as "${query}", so searching servers`);
    await liveSearch(query);
    return;
  }
  const options = people.slice(0, 24).map(choiceLabel);
  const escalate = options.length;
  options.push("Not listed? Search a server's member list");
  const picked = await ui.choose({
    title: people.length === 1
      ? `This matches "${query}"`
      : `${people.length} names match "${query}"`,
    options,
  });
  if (picked < 0) return;
  if (picked === escalate) {
    await liveSearch(query);
    return;
  }
  const chosen = people[picked];
  if (chosen) add(chosen.id, chosen.name);
}

function search() {
  return searchAndAdd().catch((err) => log.warn(`search: ${err}`));
}

function manage() {
  const rows = [...hidden.values()].sort((a, b) =>
    String(a.name).localeCompare(String(b.name))
  );
  if (rows.length === 0) {
    ui.toast("Nobody hidden yet - type a name in the field above");
    return null;
  }
  page = ui.openPage({
    title: `${rows.length} hidden on this device`,
    sections: [
      {
        type: "text",
        text: "Only this device stops drawing them. Discord still counts them online and in member totals.",
      },
      ...rows.map((row) => ({
        type: "buttons",
        title: `${row.name}  ·  ${row.id}`,
        buttons: [
          { label: "Copy ID", onPress: () => ui.copy(row.id) },
          {
            label: "Show again",
            danger: true,
            onPress: () => {
              remove(row.id);
              if (page) page.close();
              page = null;
            },
          },
        ],
      })),
      {
        type: "buttons",
        title: "This device",
        buttons: [
          {
            label: "Clear what this device stored",
            onPress: () => {
              sweepAll().catch((err) => log.warn(`sweep: ${err}`));
            },
          },
          { label: "Search that name again", onPress: search },
        ],
      },
    ],
  });
  return page;
}

function logBuild() {
  const names = diag.gatewayNames.length ? diag.gatewayNames : Object.keys(gateway);
  const wanted = /typing|voice|presence|member|search|relationship|channel|read|call|reaction/i;
  log.info(`${names.length} gateway events: ${names.join(", ")}`);
  log.info(`people-shaped: ${names.filter((name) => wanted.test(name)).join(", ")}`);
  log.info(`hooked: ${diag.hooked.join(", ") || "none"}`);
  log.info(`no handle for: ${diag.missing.join(", ") || "none"}`);
  log.info(`seen but not handled: ${[...reported].join(", ") || "none"}`);
  log.info(`messages seen: ${diag.msgSamples.length}, dropped: ${diag.msgDrops}`);
  log.info(
    `erased: queued ${diag.erased.queued}, dispatched ${diag.erased.dispatched}, ` +
      `refused ${diag.erased.refused}, no api ${diag.erased.noApi}, sweeps ${diag.erased.sweeps}`
  );
  if (diag.erased.errors.length) log.info(`erase errors: ${diag.erased.errors.join(" | ")}`);
  log.info(
    `local deletes: ${diag.local.ok} accepted, ${diag.local.no} refused, ${diag.local.threw} threw; ` +
      `api ${diag.local.api ? "present" : "absent"}`
  );
  log.info(`their cache rows: ${diag.erased.before} before a sweep, ${diag.erased.after} after`);
  log.info(
    `cache: ${Object.entries(diag.cache.counts).map(([one, n]) => `${one} ${n}`).join(", ") || "unreadable"}` +
      `; keys ${diag.cache.keys.join("/") || "none"}; errs ${diag.cache.errs.join(" | ") || "none"}`
  );
  log.info(`api reads: ${diag.api.rooms || "-"} | ${diag.api.names || "-"} | ${diag.api.guilds || "-"}`);
  log.info(`entry points: commands ${diag.entry.commands || "-"}, profile tab ${diag.entry.profileTab || "-"}`);
  log.info(
    `their other rows: ${diag.erased.rooms} DMs -> ${diag.erased.dmsLeft} left, ` +
      `${diag.erased.friends} friend rows -> ${diag.erased.friendsLeft} left`
  );
  log.info(`rest: ${diag.restSeen} message pages parsed, ${diag.restDrops} of theirs dropped`);
  if (diag.local.errors.length) log.info(`local errors: ${diag.local.errors.join(" | ")}`);
  for (const sample of diag.msgSamples) {
    log.info(`message shape: ${JSON.stringify(sample)}`);
  }
  log.info(`responses: ${diag.responseCount}, paths: ${diag.paths.join(" | ") || "none yet"}`);
  if (diag.responseErr.length) log.info(`errors: ${diag.responseErr.join(" | ")}`);
  log.info(`platform: ${idText(phoenix.platform) || "unknown"}`);
  try {
    ui.copy(JSON.stringify(diag));
    ui.toast("The report is on your clipboard too");
  } catch {
    // The log lines above are enough.
  }
}

// ---- wiring ---------------------------------------------------------------

function setMe(id) {
  const text = idText(id);
  if (!text || text === me) return;
  me = text;
  if (hidden.delete(text)) {
    writeStore();
    log.warn("refused hiding your own account");
  }
}

readStore();
phoenix.discord
  .me()
  .then((user) => setMe(user?.id))
  .catch(() => {});
if (gateway.ready) {
  phoenix.on(gateway.ready, (ready) => {
    setMe(ready?.user?.id);
    lists.clear();
    gone.clear();
    goneOrder.length = 0;
  });
}

diag.gatewayNames = Object.keys(gateway);
diag.platform = idText(phoenix.platform) || "unknown";
diag.at = new Date().toISOString();

// Hook by name, one explicit call per surface, so a build that does not expose
// an event shows up in the report instead of quietly hiding nothing.
for (const name of Object.keys(HANDLERS)) {
  const sig = gateway[name];
  if (!sig) {
    diag.missing.push(name);
    continue;
  }
  try {
    phoenix.hook(sig, {
      before: (payload) => {
        hookDepth += 1;
        try {
          return HANDLERS[name](payload);
        } finally {
          hookDepth -= 1;
        }
      },
    });
    diag.hooked.push(name);
  } catch (err) {
    log.warn(`hooking ${name}: ${err}`);
    diag.responseErr.push(`hook ${name}: ${err}`);
  }
}

const handled = new Set(diag.hooked);
for (const name of diag.gatewayNames) {
  if (handled.has(name)) continue;
  const sig = gateway[name];
  if (!sig) continue;
  try {
    // Observe anything we do not know how to rewrite, so the log can show what
    // still leaks instead of guessing at it.
    phoenix.on(sig, (payload) => {
      if (!active() || reported.has(name)) return;
      const id = userIdOf(payload) || (Array.isArray(payload) ? userIdOf(payload[0]) : "");
      if (!isHidden(id)) return;
      reported.add(name);
      log.info(`${name} carries a hidden person but is left alone`);
    });
  } catch (err) {
    log.warn(`watching ${name}: ${err}`);
  }
}

let intercepted = 0;
for (const entry of RESPONSES) {
  const label = idText(entry.filter.pathPrefix);
  try {
    phoenix.discord.onResponse({ method: "GET", ...entry.filter }, rewriteResponse);
    intercepted += 1;
  } catch (err) {
    log.warn(`intercepting ${label}: ${err}`);
    diag.responseErr.push(`response ${label}: ${err}`);
  }
}

// Path shapes only, no bodies and no headers: this build's history could come
// from the cache, from REST, or from a command the filters never see, and the
// only way to tell is to watch what the client actually asks for.
try {
  phoenix.discord.onResponse({}, (res) => {
    notePath(res);
    if (pathHits.size % 10 === 0) saveDiag();
  });
} catch (err) {
  diag.responseErr.push(`tracing paths: ${err}`);
}

async function roomsOf(text) {
  const pinned = await syncDmsFromCache(text, true);
  if (pinned) return pinned;
  return apiRooms(text);
}

// Pin the DM channels of everyone already on the list, and erase what the client
// already stored of them so the sweep settles before the next open.
(async () => {
  await probeCache();
  await freePinnedGroups();
  for (const id of [...hidden.keys()]) {
    await roomsOf(id);
    await eraseCached(id);
  }
})().catch((err) => log.warn(`seeding DMs: ${err}`));

saveDiag();

ui.addMessageAction({
  // No `icon`: the only drawable names the docs prove are Phoenix's own, and a phone
  // shows nothing for one it cannot resolve.
  label: "Hide this person",
  danger: true,
  visible(ctx) {
    const id = userIdOf(ctx?.message);
    return !!settings.enabled && !!id && !isSelf(id) && !isHidden(id);
  },
  onPress(ctx) {
    const author = ctx?.message?.author;
    const id = userIdOf(ctx?.message);
    if (id) add(id, author?.global_name || author?.username || id);
  },
});

ui.addMessageAction({
  label: "Show this person again",
  visible(ctx) {
    return isHidden(userIdOf(ctx?.message));
  },
  onPress(ctx) {
    const id = userIdOf(ctx?.message);
    if (id) remove(id);
  },
});

// ---- entry points that need no settings page ------------------------------
// A phone makes the settings page three taps and a keyboard away, so the same actions
// live where the person already is: their profile, a message, the message box.

async function resolvePerson(input) {
  const direct = directId(input);
  if (direct) return { id: direct, name: (await cachedName(direct)) || direct };
  const key = idText(input).toLowerCase().replace(/[%_[\]]/g, "").trim();
  if (!key) {
    ui.toast("Type a name or a user id after the command");
    return null;
  }
  const people = rankPeople([...(await cacheMatches(key)).values()], key);
  if (people.length === 0) {
    await liveSearch(idText(input).trim());
    return null;
  }
  if (people.length === 1) return people[0];
  const picked = await ui.choose({
    title: `${people.length} names match "${idText(input).trim()}"`,
    options: people.slice(0, 24).map(choiceLabel),
  });
  return people[picked] ?? null;
}

function registerCommands() {
  if (!phoenix.commands?.register) {
    diag.entry.commands = "absent";
    return;
  }
  try {
    phoenix.commands.register({
      name: "hide",
      description: "Hide somebody on this device",
      async execute(args) {
        const person = await resolvePerson(args);
        if (person) add(person.id, person.name);
      },
    });
    phoenix.commands.register({
      name: "unhide",
      description: "Stop hiding somebody on this device",
      async execute(args) {
        const person = await resolvePerson(args);
        if (person) remove(person.id);
      },
    });
    phoenix.commands.register({
      name: "hidden",
      description: "People this device hides",
      execute() {
        manage();
      },
    });
    diag.entry.commands = "hide, unhide, hidden";
  } catch (err) {
    log.warn(`commands: ${err}`);
    diag.entry.commands = `failed: ${String(err).slice(0, 40)}`;
  }
}

function registerProfileTab() {
  if (!ui.addProfileTab) {
    diag.entry.profileTab = "absent";
    return;
  }
  try {
    profileTab = ui.addProfileTab({
      title: "Hidden",
      render(ctx) {
        const id = idText(ctx?.userId);
        if (!id) return [{ type: "text", text: "Nobody on this profile" }];
        if (isSelf(id)) return [{ type: "text", text: "This is you" }];
        const row = hidden.get(id);
        if (row) {
          return [
            { type: "text", text: `${row.name} is hidden on this device` },
            { type: "button", label: "Show them again", onPress: () => remove(id) },
          ];
        }
        return [
          { type: "button", label: "Hide this person", danger: true, onPress: () => add(id, "") },
          { type: "text", text: "Only this device stops drawing them" },
        ];
      },
    });
    diag.entry.profileTab = "added";
  } catch (err) {
    log.warn(`profile tab: ${err}`);
    diag.entry.profileTab = `failed: ${String(err).slice(0, 40)}`;
  }
}

registerCommands();
registerProfileTab();

phoenix.onUnload(() => {
  if (page) page.close();
});

log.info(
  `ready: ${diag.hooked.length} of ${diag.gatewayNames.length} gateway events rewritten` +
    (diag.missing.length ? `, no handle for ${diag.missing.join(", ")}` : "") +
    `, ${intercepted} response paths, ${hidden.size} hidden ` +
    `(${[...hidden.values()].map((row) => row.name).join(", ") || "nobody"})`
);
