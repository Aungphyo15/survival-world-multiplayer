const express = require("express");
const http = require("http");
const fs = require("fs");
const path = require("path");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

const PORT = process.env.PORT || 8000;
const SAVE_FILE = path.join(__dirname, "world.json");
app.use(express.static(__dirname));

const players = new Map();
const sessions = new Map();
let structures = [];
let resources = { wood: 0, stone: 0, plants: 0, berries: 0 };

// Load saved world progress if it exists
function loadWorld() {
  try {
    if (fs.existsSync(SAVE_FILE)) {
      const data = JSON.parse(fs.readFileSync(SAVE_FILE, "utf8"));
      if (Array.isArray(data.structures)) structures = data.structures;
      if (data.resources && typeof data.resources === "object") {
        resources = {
          wood: Number(data.resources.wood) || 0,
          stone: Number(data.resources.stone) || 0,
          plants: Number(data.resources.plants) || 0,
          berries: Number(data.resources.berries) || 0
        };
      }
      console.log(`Loaded saved world: ${structures.length} structures.`);
    }
  } catch (err) {
    console.error("Failed to load world.json:", err.message);
  }
}

let saveTimer = null;
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      fs.writeFileSync(SAVE_FILE, JSON.stringify({ structures, resources }, null, 2), "utf8");
    } catch (err) {
      console.error("Failed to save world.json:", err.message);
    }
  }, 1500);
}
loadWorld();

// Exact 65-second Day / Night cycle (45s DAY, 20s NIGHT)
const DAY_DURATION = 45;
const NIGHT_DURATION = 20;
const CYCLE_DURATION = DAY_DURATION + NIGHT_DURATION;
let cycleElapsed = 0;
let isNight = false;

function getTimeState() {
  const phase = isNight ? "NIGHT" : "DAY";
  const remaining = isNight
    ? Math.max(0, Math.ceil(CYCLE_DURATION - cycleElapsed))
    : Math.max(0, Math.ceil(DAY_DURATION - cycleElapsed));
  return { phase, remaining, cycleElapsed: Number(cycleElapsed.toFixed(2)) };
}

function terrainHeight(x, z) {
  return Math.sin(x * 0.06) * 2 + Math.cos(z * 0.07) * 2 + Math.sin((x + z) * 0.035) * 1.5;
}

// Deterministic shared resource field
const nodes = [];
let seed = 9137;
function random() {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 4294967296;
}

for (let i = 0; i < 165; i++) {
  const x = (random() - 0.5) * 220;
  const z = (random() - 0.5) * 220;
  if (Math.hypot(x, z) < 9) continue;
  const roll = random();
  let kind = "tree", hp = 3;
  if (roll < 0.48) { kind = "tree"; hp = 3; }
  else if (roll < 0.70) { kind = "rock"; hp = 2; }
  else if (roll < 0.86) { kind = "plant"; hp = 1; }
  else { kind = "berry"; hp = 1; }
  nodes.push({ id: `node-${i}`, kind, x, z, hp, maxHp: hp, active: true, respawnAt: 0 });
}

// --- Safe Player Spawn & Collision Detection ---
const PLAYER_RADIUS = 0.52;

function toLocal(wx, wz, b) {
  const dx = wx - b.x, dz = wz - b.z;
  const c = Math.cos(-(b.yaw || 0)), s = Math.sin(-(b.yaw || 0));
  return { x: dx * c - dz * s, z: dx * s + dz * c };
}

function isBlockedForPlayer(x, z, curY = 0) {
  if (Math.abs(x) > 120 || Math.abs(z) > 120) return true;
  for (const n of nodes) {
    if (!n.active) continue;
    const dx = x - n.x, dz = z - n.z;
    const r = n.kind === "tree" ? 0.95 : n.kind === "rock" ? 1.1 : n.kind === "berry" ? 0.65 : 0.3;
    if (dx * dx + dz * dz < (PLAYER_RADIUS + r) * (PLAYER_RADIUS + r)) return true;
  }
  for (const b of structures) {
    const l = toLocal(x, z, b);
    if ((b.kind === "wall" || b.kind === "window") && curY < 2.4) {
      if (Math.abs(l.x) < 1.8 + PLAYER_RADIUS && Math.abs(l.z) < 0.25 + PLAYER_RADIUS) return true;
    } else if (b.kind === "doorframe" && curY < 2.4) {
      if (Math.abs(l.z) < 0.25 + PLAYER_RADIUS && Math.abs(l.x) > 0.78 && Math.abs(l.x) < 1.85 + PLAYER_RADIUS) return true;
    } else if (b.kind === "door" && !b.open && curY < 2.2) {
      if (Math.abs(l.x) < 0.95 + PLAYER_RADIUS && Math.abs(l.z) < 0.2 + PLAYER_RADIUS) return true;
    } else if (b.kind === "chest" && curY < 0.9) {
      if (Math.abs(l.x) < 0.65 + PLAYER_RADIUS && Math.abs(l.z) < 0.5 + PLAYER_RADIUS) return true;
    } else if (b.kind === "shelter" && curY < 2.0) {
      for (const px of [-1.5, 1.5]) {
        for (const pz of [-0.9, 0.9]) {
          if (Math.hypot(l.x - px, l.z - pz) < 0.25 + PLAYER_RADIUS) return true;
        }
      }
    } else if (b.kind === "watchtower" && curY < 4.2) {
      for (const px of [-1.2, 1.2]) {
        for (const pz of [-1.2, 1.2]) {
          if (Math.hypot(l.x - px, l.z - pz) < 0.25 + PLAYER_RADIUS) return true;
        }
      }
    }
  }
  return false;
}

function findSafePosition(startX, startZ, curY = 0) {
  const sx = Math.max(-118, Math.min(118, Number(startX) || 0));
  const sz = Math.max(-118, Math.min(118, Number(startZ) || 0));
  if (!isBlockedForPlayer(sx, sz, curY)) return { x: sx, z: sz };

  // Search outward in concentric rings for the nearest safe position
  for (let r = 1.0; r <= 28; r += 0.8) {
    const steps = Math.max(12, Math.round(r * 6));
    for (let i = 0; i < steps; i++) {
      const a = (i / steps) * Math.PI * 2;
      const nx = sx + Math.cos(a) * r;
      const nz = sz + Math.sin(a) * r;
      if (!isBlockedForPlayer(nx, nz, 0)) {
        return { x: Number(nx.toFixed(2)), z: Number(nz.toFixed(2)) };
      }
    }
  }

  // Fallback: clear spot near camp origin
  for (let r = 0; r <= 20; r += 1.0) {
    for (let i = 0; i < 16; i++) {
      const a = (i / 16) * Math.PI * 2;
      const nx = Math.cos(a) * r;
      const nz = Math.sin(a) * r;
      if (!isBlockedForPlayer(nx, nz, 0)) {
        return { x: Number(nx.toFixed(2)), z: Number(nz.toFixed(2)) };
      }
    }
  }
  return { x: 0, z: 0 };
}

// Authoritative shared wildlife simulation
const ANIMAL_KINDS = ["deer", "rabbit", "boar", "fox"];
const animals = [];
for (let i = 0; i < 32; i++) {
  const x = (random() - 0.5) * 185;
  const z = (random() - 0.5) * 185;
  const kind = ANIMAL_KINDS[i % ANIMAL_KINDS.length];
  animals.push({
    id: `animal-${i}`, kind,
    x: Math.hypot(x, z) < 14 ? x + 20 : x,
    z: Math.hypot(x, z) < 14 ? z + 20 : z,
    yaw: random() * Math.PI * 2,
    state: "idle", speed: 0,
    turnTimer: 1 + random() * 4,
    stateTimer: 1 + random() * 3
  });
}

// Server-authoritative Zombies (spawn only at NIGHT)
const zombies = [];
let zombieIdCounter = 1;

function spawnZombiesForNight() {
  zombies.length = 0;
  const playerList = [...players.values()];
  const count = Math.min(10, Math.max(4, playerList.length * 3));
  for (let i = 0; i < count; i++) {
    let zx = 0, zz = 0, attempts = 0;
    while (attempts < 20) {
      zx = (Math.random() - 0.5) * 140;
      zz = (Math.random() - 0.5) * 140;
      const farEnough = playerList.every(p => Math.hypot(zx - p.x, zz - p.z) > 18);
      if (farEnough || playerList.length === 0) break;
      attempts++;
    }
    zombies.push({
      id: `zombie-${zombieIdCounter++}`,
      x: zx, z: zz, yaw: Math.random() * Math.PI * 2,
      state: "walk", speed: 1.6
    });
  }
  io.emit("zombiesSpawned", zombies);
}

function clearZombiesForDay() {
  if (zombies.length > 0) {
    zombies.length = 0;
    io.emit("zombiesCleared");
  }
}

function isBlockedForNPC(x, z) {
  if (Math.hypot(x, z) > 115) return true;
  for (const n of nodes) {
    if (!n.active) continue;
    const r = n.kind === "tree" ? 1.2 : n.kind === "rock" ? 1.25 : 0.45;
    if (Math.hypot(x - n.x, z - n.z) < r + 0.5) return true;
  }
  for (const s of structures) {
    if (s.kind === "door" && s.open) continue;
    if (s.kind === "platform") continue;
    if (s.kind === "wall" || s.kind === "window" || s.kind === "door" || s.kind === "doorframe") {
      if (Math.hypot(x - s.x, z - s.z) < 1.6) return true;
    } else if (Math.abs(x - s.x) < 2.1 && Math.abs(z - s.z) < 1.5) {
      return true;
    }
  }
  return false;
}

// Main server tick (20 Hz)
let lastTick = Date.now();
let lastAnimalBroadcast = 0;
let lastZombieBroadcast = 0;
let lastTimeBroadcast = 0;
let lastSurvivalTick = Date.now();

setInterval(() => {
  const now = Date.now();
  const dt = Math.min((now - lastTick) / 1000, 0.1);
  lastTick = now;

  // 1. Exact 45s DAY / 20s NIGHT cycle
  cycleElapsed += dt;
  if (cycleElapsed >= CYCLE_DURATION) cycleElapsed -= CYCLE_DURATION;
  const shouldBeNight = cycleElapsed >= DAY_DURATION;
  if (shouldBeNight !== isNight) {
    isNight = shouldBeNight;
    if (isNight) {
      spawnZombiesForNight();
      io.emit("notice", "Night has fallen! Watch out for zombies.");
    } else {
      clearZombiesForDay();
      io.emit("notice", "Daytime has returned. Zombies vanished.");
    }
    io.emit("timeUpdate", getTimeState());
  } else if (now - lastTimeBroadcast >= 1000) {
    lastTimeBroadcast = now;
    io.emit("timeUpdate", getTimeState());
  }

  // 2. Resource respawning
  for (const n of nodes) {
    if (!n.active && n.respawnAt > 0 && now >= n.respawnAt) {
      n.active = true; n.hp = n.maxHp; n.respawnAt = 0;
      io.emit("nodeRespawned", { id: n.id, kind: n.kind, x: n.x, z: n.z, hp: n.hp, maxHp: n.maxHp, active: true });
    }
  }

  const playerList = [...players.values()];

  // 3. Animal AI
  for (const a of animals) {
    let nearest = null, nearestDist = 14;
    for (const p of playerList) {
      const d = Math.hypot(a.x - p.x, a.z - p.z);
      if (d < nearestDist) { nearestDist = d; nearest = p; }
    }
    if (nearest && (a.kind === "deer" || a.kind === "rabbit" || a.kind === "fox")) {
      a.state = "run"; a.yaw = Math.atan2(a.x - nearest.x, a.z - nearest.z);
      a.speed = a.kind === "rabbit" ? 4.4 : a.kind === "deer" ? 4.8 : 4.0;
    } else if (nearest && a.kind === "boar" && nearestDist < 8) {
      a.state = "run"; a.yaw = Math.atan2(a.x - nearest.x, a.z - nearest.z) + 0.4; a.speed = 3.8;
    } else {
      a.stateTimer -= dt;
      if (a.stateTimer <= 0) {
        if (Math.random() < 0.35) { a.state = "idle"; a.speed = 0; a.stateTimer = 1.8 + Math.random() * 2.5; }
        else { a.state = "walk"; a.speed = a.kind === "rabbit" ? 1.8 : 1.3 + Math.random() * 0.6; a.yaw = Math.random() * Math.PI * 2; a.stateTimer = 2.5 + Math.random() * 4.5; }
      }
      a.turnTimer -= dt;
      if (a.turnTimer <= 0 && a.state === "walk") { a.yaw += (Math.random() - 0.5) * 1.4; a.turnTimer = 2 + Math.random() * 3; }
    }
    if (a.speed > 0) {
      const nx = a.x + Math.sin(a.yaw) * a.speed * dt;
      const nz = a.z + Math.cos(a.yaw) * a.speed * dt;
      if (!isBlockedForNPC(nx, nz)) { a.x = nx; a.z = nz; }
      else { a.yaw += Math.PI * 0.65 + (Math.random() - 0.5) * 0.5; }
    }
  }

  if (now - lastAnimalBroadcast >= 100) {
    lastAnimalBroadcast = now;
    io.emit("animalsUpdate", animals.map(a => ({
      id: a.id, x: Number(a.x.toFixed(2)), z: Number(a.z.toFixed(2)), yaw: Number(a.yaw.toFixed(2)), state: a.state
    })));
  }

  // 4. Zombie AI (only active at NIGHT)
  if (isNight && zombies.length > 0) {
    for (const z of zombies) {
      let target = null, bestDist = 28;
      for (const p of playerList) {
        if (p.y > 1.8) continue;
        const d = Math.hypot(z.x - p.x, z.z - p.z);
        if (d < bestDist) { bestDist = d; target = p; }
      }
      if (target) {
        z.state = "chase";
        z.yaw = Math.atan2(target.x - z.x, target.z - z.z);
        z.speed = 3.1;
        if (bestDist < 1.35 && now - (target.lastZombieHit || 0) > 1500) {
          target.lastZombieHit = now;
          target.health = Math.max(0, target.health - 12);
          io.to(target.id).emit("survivalUpdate", {
            health: Math.round(target.health), hunger: Math.round(target.hunger),
            tools: target.tools, equipped: target.equipped
          });
          io.to(target.id).emit("notice", "A zombie hit you! -12 Health");
          if (target.health <= 0) {
            target.health = 100; target.hunger = 100;
            const safe = findSafePosition((Math.random() - 0.5) * 6, (Math.random() - 0.5) * 6, 0);
            target.x = safe.x; target.z = safe.z; target.y = 0;
            io.to(target.id).emit("respawned", { x: target.x, y: 0, z: target.z, health: 100, hunger: 100 });
            io.emit("notice", `${target.name} respawned at camp.`);
          }
        }
      } else {
        z.state = "walk"; z.speed = 1.4;
        if (Math.random() < 0.02) z.yaw += (Math.random() - 0.5) * 1.5;
      }
      const nx = z.x + Math.sin(z.yaw) * z.speed * dt;
      const nz = z.z + Math.cos(z.yaw) * z.speed * dt;
      if (!isBlockedForNPC(nx, nz)) { z.x = nx; z.z = nz; }
      else { z.yaw += Math.PI * 0.5; }
    }

    if (now - lastZombieBroadcast >= 100) {
      lastZombieBroadcast = now;
      io.emit("zombiesUpdate", zombies.map(z => ({
        id: z.id, x: Number(z.x.toFixed(2)), z: Number(z.z.toFixed(2)), yaw: Number(z.yaw.toFixed(2)), state: z.state
      })));
    }
  }

  // 5. Survival hunger & campfire recovery every 2s
  if (now - lastSurvivalTick >= 2000) {
    lastSurvivalTick = now;
    for (const p of playerList) {
      let changed = false;
      const nearFire = structures.some(s => s.kind === "campfire" && Math.hypot(s.x - p.x, s.z - p.z) < 6.5);
      if (p.hunger > 0) { p.hunger = Math.max(0, p.hunger - (p.running ? 1.4 : 0.7)); changed = true; }
      if (p.hunger <= 0 && p.health > 0) { p.health = Math.max(0, p.health - 2.5); changed = true; }
      else if (nearFire && p.health < 100 && p.hunger > 20) { p.health = Math.min(100, p.health + 2); changed = true; }
      if (changed) {
        io.to(p.id).emit("survivalUpdate", {
          health: Math.round(p.health), hunger: Math.round(p.hunger),
          tools: p.tools, equipped: p.equipped
        });
      }
    }
  }
}, 50);

function publicPlayer(p) {
  return {
    id: p.id, name: p.name, x: p.x, y: p.y, z: p.z,
    yaw: p.yaw, pitch: p.pitch, color: p.color,
    health: Math.round(p.health), running: !!p.running,
    climbing: !!p.climbing, equipped: p.equipped || "none"
  };
}

function snapshot() {
  return {
    players: [...players.values()].map(publicPlayer),
    nodes: nodes.map(n => ({ id: n.id, kind: n.kind, x: n.x, z: n.z, hp: n.hp, maxHp: n.maxHp, active: n.active })),
    structures: structures.slice(),
    animals: animals.map(a => ({ id: a.id, kind: a.kind, x: a.x, z: a.z, yaw: a.yaw, state: a.state })),
    zombies: zombies.map(z => ({ id: z.id, x: z.x, z: z.z, yaw: z.yaw, state: z.state })),
    resources: { ...resources },
    time: getTimeState()
  };
}

function safeText(value, max) { return String(value ?? "").replace(/[<>]/g, "").trim().slice(0, max); }
function sendNotice(socket, message) { socket.emit("notice", message); }

const COSTS = {
  shelter: { wood: 12, plants: 4, stone: 0, type: "structure" },
  watchtower: { wood: 14, plants: 0, stone: 4, type: "structure" },
  platform: { wood: 6, plants: 0, stone: 0, type: "structure" },
  wall: { wood: 6, plants: 0, stone: 0, type: "structure" },
  window: { wood: 5, plants: 0, stone: 0, type: "structure" },
  doorframe: { wood: 5, plants: 0, stone: 0, type: "structure" },
  door: { wood: 4, plants: 0, stone: 1, type: "structure" },
  campfire: { wood: 5, plants: 0, stone: 6, type: "structure" },
  chest: { wood: 8, plants: 0, stone: 0, type: "structure" },
  axe: { wood: 4, stone: 3, plants: 0, type: "tool" },
  pickaxe: { wood: 4, stone: 5, plants: 0, type: "tool" }
};

io.on("connection", socket => {
  socket.on("join", data => {
    if (players.has(socket.id)) return;
    const name = safeText(data && data.name, 18) || "Survivor";
    const token = safeText(data && data.token, 64) || `tok-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const colors = [0x4d91d1, 0xd17a4d, 0x8b65c9, 0x4eaa78, 0xc5a13b, 0xc45d82];
    const saved = sessions.get(token);

    const rawX = saved ? saved.x : (Math.random() - 0.5) * 8;
    const rawZ = saved ? saved.z : (Math.random() - 0.5) * 8;
    const safe = findSafePosition(rawX, rawZ, 0);
    const wasRelocated = Math.hypot(safe.x - rawX, safe.z - rawZ) > 0.2;

    const p = {
      id: socket.id, token, name,
      x: safe.x, y: 0, z: safe.z,
      yaw: saved ? saved.yaw : 0, pitch: 0,
      color: saved ? saved.color : colors[Math.floor(Math.random() * colors.length)],
      health: saved ? saved.health : 100,
      hunger: saved ? saved.hunger : 100,
      tools: saved ? { ...saved.tools } : { axe: false, pickaxe: false },
      equipped: saved ? saved.equipped : "none",
      running: false, climbing: false, lastZombieHit: 0
    };

    players.set(socket.id, p);
    socket.emit("welcome", {
      id: socket.id, token,
      me: { x: p.x, y: p.y, z: p.z, yaw: p.yaw, health: Math.round(p.health), hunger: Math.round(p.hunger), tools: p.tools, equipped: p.equipped },
      state: snapshot(),
      relocated: wasRelocated
    });
    socket.broadcast.emit("playerJoined", publicPlayer(p));
    io.emit("playerCount", players.size);
  });

  socket.on("move", data => {
    const p = players.get(socket.id);
    if (!p || !data) return;
    const x = Number(data.x), z = Number(data.z), y = Number(data.y);
    const yaw = Number(data.yaw), pitch = Number(data.pitch);
    if (![x, z, y, yaw, pitch].every(Number.isFinite)) return;
    p.x = Math.max(-122, Math.min(122, x));
    p.z = Math.max(-122, Math.min(122, z));
    p.y = Math.max(0, Math.min(14, y));
    p.yaw = yaw;
    p.pitch = Math.max(-1.45, Math.min(1.45, pitch));
    p.running = !!data.running;
    p.climbing = !!data.climbing;
    if (typeof data.equipped === "string") p.equipped = data.equipped;
    socket.broadcast.emit("playerMoved", publicPlayer(p));
  });

  // Stuck-player rescue handler
  socket.on("rescue", () => {
    const p = players.get(socket.id);
    if (!p) return;
    const safe = findSafePosition(p.x, p.z, 0);
    p.x = safe.x; p.z = safe.z; p.y = 0;
    socket.emit("rescued", { x: p.x, y: 0, z: p.z });
    socket.broadcast.emit("playerMoved", publicPlayer(p));
    sendNotice(socket, "Moved to nearest safe spot!");
  });

  socket.on("gather", id => {
    const p = players.get(socket.id);
    if (!p) return;
    const node = nodes.find(n => n.id === id && n.active);
    if (!node) return;
    if (Math.hypot(node.x - p.x, node.z - p.z) > 7.5) { sendNotice(socket, "Move closer to gather that resource."); return; }
    const damage = (node.kind === "tree" && p.tools.axe) || (node.kind === "rock" && p.tools.pickaxe) ? 2 : 1;
    node.hp -= damage;
    if (node.hp > 0) {
      io.emit("nodeDamaged", { id: node.id, hp: node.hp, maxHp: node.maxHp, kind: node.kind });
      socket.emit("gatherProgress", { hp: node.hp, kind: node.kind });
      return;
    }
    node.active = false; node.respawnAt = Date.now() + 45000;
    let label = "plants";
    if (node.kind === "tree") { resources.wood += p.tools.axe ? 4 : 3; label = "wood"; }
    else if (node.kind === "rock") { resources.stone += p.tools.pickaxe ? 3 : 2; label = "stone"; }
    else if (node.kind === "berry") { resources.berries += 3; label = "berries"; }
    else { resources.plants += 2; label = "plants"; }
    scheduleSave();
    io.emit("nodeChanged", { id: node.id, kind: node.kind, resources: { ...resources } });
    io.emit("notice", `${p.name} gathered ${label}.`);
  });

  socket.on("toggleDoor", id => {
    const p = players.get(socket.id);
    if (!p) return;
    const s = structures.find(item => item.id === id && item.kind === "door");
    if (!s) return;
    if (Math.hypot(s.x - p.x, s.z - p.z) > 6.5) { sendNotice(socket, "Move closer to the door."); return; }
    s.open = !s.open;
    scheduleSave();
    io.emit("doorToggled", { id: s.id, open: s.open });
  });

  socket.on("eatBerry", () => {
    const p = players.get(socket.id);
    if (!p) return;
    if (resources.berries < 1) { sendNotice(socket, "No shared berries left!"); return; }
    if (p.hunger >= 100 && p.health >= 100) { sendNotice(socket, "You are already full."); return; }
    resources.berries -= 1;
    p.hunger = Math.min(100, p.hunger + 22);
    p.health = Math.min(100, p.health + 12);
    scheduleSave();
    io.emit("resourcesUpdate", { ...resources });
    socket.emit("survivalUpdate", { health: Math.round(p.health), hunger: Math.round(p.hunger), tools: p.tools, equipped: p.equipped });
    sendNotice(socket, "Ate a berry! +22 Hunger, +12 Health");
  });

  socket.on("build", data => {
    const p = players.get(socket.id);
    if (!p || !data) return;
    const kind = safeText(data.kind, 20);
    const cost = COSTS[kind];
    if (!cost) return;
    if (cost.type === "tool" && p.tools[kind]) { sendNotice(socket, `You already crafted the ${kind}!`); return; }
    if (resources.wood < cost.wood || resources.stone < cost.stone || resources.plants < cost.plants) {
      sendNotice(socket, "Not enough shared resources yet."); return;
    }
    resources.wood -= cost.wood; resources.stone -= cost.stone; resources.plants -= cost.plants;

    if (cost.type === "tool") {
      p.tools[kind] = true; p.equipped = kind;
      scheduleSave();
      io.emit("resourcesUpdate", { ...resources });
      socket.emit("survivalUpdate", { health: Math.round(p.health), hunger: Math.round(p.hunger), tools: p.tools, equipped: p.equipped });
      io.emit("notice", `${p.name} crafted a ${kind}!`);
      return;
    }

    const yaw = Number.isFinite(Number(data.yaw)) ? Number(data.yaw) : p.yaw;
    let bx = Math.max(-118, Math.min(118, p.x - Math.sin(yaw) * 4));
    let bz = Math.max(-118, Math.min(118, p.z - Math.cos(yaw) * 4));
    let byaw = yaw;
    if (["wall", "window", "doorframe", "door", "platform"].includes(kind)) {
      const grid = 3.5;
      bx = Math.round(bx / grid) * grid;
      bz = Math.round(bz / grid) * grid;
      byaw = Math.round(yaw / (Math.PI / 2)) * (Math.PI / 2);
    }

    const structure = {
      id: `build-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      kind, owner: p.name, x: bx, z: bz, yaw: byaw,
      open: kind === "door" ? false : undefined
    };
    structures.push(structure);
    scheduleSave();
    io.emit("structureBuilt", { structure, resources: { ...resources } });

    // If any player ends up inside the newly built structure, rescue them immediately
    for (const pl of players.values()) {
      if (isBlockedForPlayer(pl.x, pl.z, pl.y)) {
        const safe = findSafePosition(pl.x, pl.z, pl.y);
        pl.x = safe.x; pl.z = safe.z;
        io.to(pl.id).emit("rescued", { x: pl.x, y: pl.y, z: pl.z });
        io.emit("playerMoved", publicPlayer(pl));
      }
    }
  });

  socket.on("chat", message => {
    const p = players.get(socket.id);
    const text = safeText(message, 180);
    if (!p || !text) return;
    if (text.toLowerCase() === "/unstuck") {
      const safe = findSafePosition(p.x, p.z, 0);
      p.x = safe.x; p.z = safe.z; p.y = 0;
      socket.emit("rescued", { x: p.x, y: 0, z: p.z });
      socket.broadcast.emit("playerMoved", publicPlayer(p));
      sendNotice(socket, "Moved to nearest safe spot!");
      return;
    }
    io.emit("chat", { name: p.name, text });
  });

  socket.on("disconnect", () => {
    const p = players.get(socket.id);
    if (!p) return;
    const safe = findSafePosition(p.x, p.z, 0);
    sessions.set(p.token, {
      x: safe.x, z: safe.z, yaw: p.yaw, color: p.color,
      health: p.health, hunger: p.hunger, tools: p.tools, equipped: p.equipped
    });
    players.delete(socket.id);
    io.emit("playerLeft", { id: socket.id, name: p.name });
    io.emit("playerCount", players.size);
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Survival World v3.0 server running on port ${PORT}`);
  console.log(`On this computer: http://localhost:${PORT}`);
});
