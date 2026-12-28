import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import mineflayer from 'mineflayer';
import pathfinderPkg from 'mineflayer-pathfinder';
import toolPkg from 'mineflayer-tool';
import { GoogleGenAI, Type } from '@google/genai';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '.env') });

const { pathfinder, Movements, goals } = pathfinderPkg;
const toolPlugin = toolPkg.plugin;

const {
  MC_HOST,
  MC_PORT = '',
  MC_USERNAME = 'GeminiBuddy',
  MC_VERSION = '',
  GEMINI_API_KEY,
  GEMINI_MODEL = 'gemini-3.5-flash-lite',
} = process.env;

if (!MC_HOST || !GEMINI_API_KEY) {
  console.error('Missing MC_HOST or GEMINI_API_KEY in bot/.env. Run: node setup.mjs');
  process.exit(1);
}

const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });
const SAFE_CMD_PREFIXES = ['tp ', 'give ', 'time ', 'weather ', 'gamemode ', 'effect '];
const TOOL_TIERS = ['wooden', 'golden', 'stone', 'iron', 'diamond', 'netherite'];
const HOSTILE_MOBS = new Set([
  'zombie', 'skeleton', 'creeper', 'spider', 'cave_spider', 'enderman', 'witch',
  'pillager', 'vindicator', 'drowned', 'husk', 'stray', 'blaze', 'slime', 'phantom',
  'piglin', 'zombified_piglin', 'hoglin', 'bogged', 'breeze',
]);

let bot = null;
let chatBusy = false;
let currentMode = 'idle';
let followTargetName = null;
let followTimer = null;
let lastFollowGoalPos = null;
let guardTimer = null;
let combatBusy = false;
const chatHistory = [];

function say(text) {
  if (!bot || !text) return;
  const chunks = String(text).match(/.{1,200}(\s|$)/g) || [String(text).slice(0, 200)];
  for (const chunk of chunks.slice(0, 2)) {
    const trimmed = chunk.trim();
    if (trimmed) {
      console.log(`[Bot] ${trimmed}`);
      bot.chat(trimmed);
    }
  }
}

function findPlayer(name) {
  if (!bot || !name) return null;
  const clean = name.replace(/^\./, '').toLowerCase();
  for (const [uname, player] of Object.entries(bot.players)) {
    if (uname === bot.username) continue;
    if (uname.replace(/^\./, '').toLowerCase() === clean) return player;
  }
  return null;
}

function stopFollowing() {
  followTargetName = null;
  lastFollowGoalPos = null;
  if (followTimer) {
    clearInterval(followTimer);
    followTimer = null;
  }
}

function stopGuarding() {
  if (guardTimer) {
    clearInterval(guardTimer);
    guardTimer = null;
  }
}

function startFollowing(targetName) {
  stopFollowing();
  followTargetName = targetName;
  currentMode = `following ${targetName}`;

  const tickFollow = () => {
    if (!bot || !followTargetName) return;
    const player = findPlayer(followTargetName);
    if (!player?.entity) return;

    const pPos = player.entity.position;
    const dist = bot.entity.position.distanceTo(pPos);

    if (dist > 36) {
      lastFollowGoalPos = null;
      bot.pathfinder.setGoal(null);
      bot.chat(`/tp @s ${player.username}`);
      return;
    }

    if (dist <= 2.5) {
      if (bot.pathfinder.isMoving()) bot.pathfinder.setGoal(null);
      lastFollowGoalPos = null;
      return;
    }

    // Only set a new pathfinder goal when idle or when the player moved > 4 blocks
    // so we don't cancel active jumps/paths every second.
    if (!bot.pathfinder.isMoving() || !lastFollowGoalPos || lastFollowGoalPos.distanceTo(pPos) > 4) {
      lastFollowGoalPos = pPos.clone();
      bot.pathfinder.setGoal(new goals.GoalNear(pPos.x, pPos.y, pPos.z, 2));
    }
  };

  tickFollow();
  followTimer = setInterval(tickFollow, 1000);
}

async function equipItem(item) {
  if (!bot || !item) return false;
  if (bot.heldItem?.type === item.type) return true;

  try {
    if (item.slot >= 36 && item.slot <= 44) {
      bot.setQuickBarSlot(item.slot - 36);
    }
    await bot.equip(item, 'hand');
    console.log(`[Tool] Equipped ${item.name} (held: ${bot.heldItem?.name || 'none'})`);
    return true;
  } catch (err) {
    console.warn(`[Tool] Failed to equip ${item.name}: ${err.message}`);
    return false;
  }
}

function sortByTier(items) {
  return [...items].sort((a, b) => {
    const ta = TOOL_TIERS.findIndex((t) => a.name.startsWith(t));
    const tb = TOOL_TIERS.findIndex((t) => b.name.startsWith(t));
    return tb - ta;
  });
}

function getPreferredToolSuffix(blockName = '') {
  const n = blockName.toLowerCase();
  if (/(stone|ore|cobble|granite|diorite|andesite|deepslate|brick|obsidian|basalt|netherrack|terracotta|concrete|coal|iron|gold|diamond|copper|emerald|lapis|redstone)/.test(n)) {
    return '_pickaxe';
  }
  if (/(log|wood|plank|stem|hyphae|chest|barrel|fence)/.test(n)) {
    return '_axe';
  }
  if (/(dirt|grass|sand|gravel|clay|snow|mud|mycelium|podzol)/.test(n)) {
    return '_shovel';
  }
  return null;
}

async function equipBestToolFor(block) {
  if (!bot || !block) return;
  const suffix = getPreferredToolSuffix(block.name);
  if (suffix) {
    const matching = sortByTier(bot.inventory.items().filter((i) => i.name.endsWith(suffix)));
    if (matching.length > 0) {
      await equipItem(matching[0]);
      return;
    }
  }
  try {
    if (bot.tool) await bot.tool.equipForBlock(block, { requireHarvest: false });
  } catch {
    // Ignore if no better tool
  }
}

async function equipBestWeapon() {
  if (!bot) return null;
  const items = bot.inventory.items();
  const swords = sortByTier(items.filter((i) => i.name.endsWith('_sword')));
  const axes = sortByTier(items.filter((i) => i.name.endsWith('_axe')));
  const best = swords[0] || axes[0];
  if (best) {
    await equipItem(best);
    return best;
  }
  return null;
}

function resolveBlockIds(query) {
  if (!bot || !query) return [];
  const q = query.toLowerCase().trim().replace(/\s+/g, '_');
  const aliases = {
    wood: ['oak_log', 'birch_log', 'spruce_log', 'dark_oak_log', 'acacia_log', 'jungle_log', 'cherry_log'],
    log: ['oak_log', 'birch_log', 'spruce_log', 'dark_oak_log', 'acacia_log', 'jungle_log'],
    logs: ['oak_log', 'birch_log', 'spruce_log', 'dark_oak_log', 'acacia_log', 'jungle_log'],
    stone: ['stone', 'cobblestone'],
    iron: ['iron_ore', 'deepslate_iron_ore'],
    coal: ['coal_ore', 'deepslate_coal_ore'],
    diamond: ['diamond_ore', 'deepslate_diamond_ore'],
    gold: ['gold_ore', 'deepslate_gold_ore'],
    copper: ['copper_ore', 'deepslate_copper_ore'],
  };
  const names = aliases[q] || [q];
  return names
    .map((n) => bot.registry.blocksByName[n]?.id)
    .filter((id) => id !== undefined);
}

async function mineBlocks(blockQuery, count = 4) {
  const ids = resolveBlockIds(blockQuery);
  if (!ids.length) {
    say(`I don't recognize block "${blockQuery}".`);
    return;
  }

  const maxCount = Math.min(Math.max(Number(count) || 4, 1), 16);
  const positions = bot.findBlocks({ matching: ids, maxDistance: 40, count: maxCount });
  if (!positions.length) {
    say(`I couldn't find any ${blockQuery} nearby.`);
    return;
  }

  currentMode = `mining ${blockQuery}`;
  let collected = 0;

  try {
    for (const pos of positions) {
      if (currentMode !== `mining ${blockQuery}`) break;
      const block = bot.blockAt(pos);
      if (!block || !ids.includes(block.type)) continue;

      try {
        // Walk within reach of the block, equip the right tool, and dig directly
        await bot.pathfinder.goto(new goals.GoalNear(pos.x, pos.y, pos.z, 3));
        const freshBlock = bot.blockAt(pos);
        if (!freshBlock || !ids.includes(freshBlock.type)) continue;

        await equipBestToolFor(freshBlock);
        await bot.lookAt(pos.offset(0.5, 0.5, 0.5), true);
        await bot.dig(freshBlock);
        collected++;

        // Step over to pick up dropped item
        await bot.pathfinder.goto(new goals.GoalNear(pos.x, pos.y, pos.z, 1)).catch(() => {});
      } catch (err) {
        console.warn(`[Mine] Skipped block at ${pos}: ${err.message}`);
      }
    }
    say(collected > 0 ? `Done! Mined ${collected} ${blockQuery}.` : `Couldn't reach any ${blockQuery}.`);
  } finally {
    if (currentMode === `mining ${blockQuery}`) currentMode = 'idle';
  }
}

async function attackEntity(targetQuery = '') {
  if (!bot || combatBusy) return;
  const q = targetQuery.toLowerCase().trim();

  const mob = bot.nearestEntity((e) => {
    if (!e || e === bot.entity || e.type === 'object') return false;
    if (e.type === 'player') return false;
    const name = (e.name || e.displayName || '').toLowerCase();
    if (q) return name.includes(q);
    return HOSTILE_MOBS.has(name);
  });

  if (!mob) {
    if (q) say(`I don't see any "${targetQuery}" nearby.`);
    return;
  }

  combatBusy = true;
  const prevMode = currentMode;
  currentMode = `fighting ${mob.name || 'mob'}`;
  try {
    await equipBestWeapon();
    for (let i = 0; i < 12; i++) {
      if (!mob.isValid || !bot.entities[mob.id]) break;
      const dist = bot.entity.position.distanceTo(mob.position);
      if (dist > 24) break;
      if (dist > 2.8) {
        bot.pathfinder.setGoal(new goals.GoalNear(mob.position.x, mob.position.y, mob.position.z, 2));
      } else {
        bot.pathfinder.setGoal(null);
        await bot.lookAt(mob.position.offset(0, (mob.height || 1.6) * 0.7, 0), true);
        bot.attack(mob);
      }
      await new Promise((r) => setTimeout(r, 600));
    }
  } finally {
    combatBusy = false;
    if (currentMode.startsWith('fighting ')) currentMode = prevMode.startsWith('fighting') ? 'idle' : prevMode;
  }
}

const FALLBACK_MODELS = [...new Set([GEMINI_MODEL, 'gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-3.8-flash'])];

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)),
  ]);
}

async function askGemini(sender, message) {
  chatHistory.push(`${sender}: ${message}`);
  if (chatHistory.length > 12) chatHistory.shift();

  const inv =
    bot.inventory
      .items()
      .slice(0, 12)
      .map((i) => `${i.name}x${i.count}`)
      .join(', ') || 'empty';

  const pos = bot.entity?.position;
  const posStr = pos ? `${Math.round(pos.x)}, ${Math.round(pos.y)}, ${Math.round(pos.z)}` : 'unknown';

  const prompt = `
Bot status:
- Health: ${Math.round(bot.health ?? 20)}/20, Food: ${Math.round(bot.food ?? 20)}/20
- Held item: ${bot.heldItem?.name || 'empty'}
- Position: ${posStr}
- Current task: ${currentMode}
- Inventory: ${inv}

Recent chat:
${chatHistory.join('\n')}

Latest message from "${sender}": "${message}"

Pick a short reply and optional action:
- "none": just talk
- "come": walk to the player once
- "follow": follow the player continuously
- "stop": stop walking, mining, or guarding
- "mine": mine nearby blocks (set blockName like "oak_log", "coal_ore", "stone", "iron_ore", "dirt", and count 1-16)
- "attack": attack a nearby mob (set mobName like "zombie", "skeleton", or "" for nearest hostile mob)
- "guard": protect player by attacking nearby hostile mobs automatically
- "equip": equip an item from inventory (set itemName like "pickaxe", "sword", "axe")
- "drop": walk to player and toss an item from inventory (set itemName)
- "run_command": run a safe OP command without leading '/' (only if asked)
`.trim();

  let lastErr;
  for (const model of FALLBACK_MODELS) {
    try {
      console.log(`[Gemini] Asking ${model}...`);
      const res = await withTimeout(
        ai.models.generateContent({
          model,
          contents: prompt,
          config: {
            systemInstruction:
              'You are GeminiBuddy, a helpful, witty AI Minecraft player. Keep replies under 180 characters. For block names use Minecraft IDs like oak_log, stone, coal_ore, iron_ore, dirt, sand.',
            responseMimeType: 'application/json',
            responseJsonSchema: {
              type: Type.OBJECT,
              properties: {
                reply: { type: Type.STRING },
                action: {
                  type: Type.STRING,
                  enum: ['none', 'come', 'follow', 'stop', 'mine', 'attack', 'guard', 'equip', 'drop', 'run_command'],
                },
                targetPlayer: { type: Type.STRING },
                blockName: { type: Type.STRING },
                count: { type: Type.INTEGER },
                mobName: { type: Type.STRING },
                itemName: { type: Type.STRING },
                command: { type: Type.STRING },
              },
              required: ['reply', 'action'],
            },
          },
        }),
        8000,
        model
      );
      return JSON.parse(res.text);
    } catch (err) {
      lastErr = err;
      console.warn(`Model ${model} failed (${err.message}), trying next...`);
    }
  }
  throw lastErr;
}

function startBot() {
  stopFollowing();
  stopGuarding();

  const options = {
    host: MC_HOST,
    username: MC_USERNAME,
    auth: 'offline',
  };
  if (MC_PORT.trim()) options.port = Number(MC_PORT.trim());
  if (MC_VERSION.trim()) options.version = MC_VERSION.trim();

  console.log(`Connecting to ${MC_HOST}${options.port ? ':' + options.port : ' (SRV auto)'}...`);
  bot = mineflayer.createBot(options);
  bot.loadPlugin(pathfinder);
  bot.loadPlugin(toolPlugin);

  bot.once('spawn', () => {
    const movements = new Movements(bot);
    movements.canDig = false;
    movements.allow1by1towers = false;
    movements.allowParkour = true;
    movements.allowSprinting = true;
    movements.canOpenDoors = true;
    movements.maxDropDown = 4;
    movements.scafoldingBlocks = [];
    bot.pathfinder.setMovements(movements);

    // Workaround for Mineflayer 1.21+/26.1 bounding-box edge case so 1-block step-ups work
    setTimeout(() => bot?.chat('/attribute @s minecraft:scale base set 0.9'), 800);

    let lastPos = bot.entity.position.clone();
    let stuckTicks = 0;
    let stuckStrikes = 0;
    let strafeRight = true;
    let jumpPulseUntil = 0;

    bot.on('physicsTick', () => {
      if (jumpPulseUntil && Date.now() > jumpPulseUntil) {
        jumpPulseUntil = 0;
        bot.setControlState('jump', false);
      }

      if (!bot.pathfinder.isMoving()) {
        stuckTicks = 0;
        stuckStrikes = 0;
        lastPos = bot.entity.position.clone();
        return;
      }

      // Immediate jump when touching a 1-block ledge or swimming in water
      if ((bot.entity.isCollidedHorizontally && bot.entity.onGround) || bot.entity.isInWater) {
        bot.setControlState('jump', true);
        jumpPulseUntil = Date.now() + 180;
      }

      if (bot.entity.position.distanceTo(lastPos) < 0.05) {
        stuckTicks++;
      } else {
        stuckTicks = 0;
        stuckStrikes = 0;
        lastPos = bot.entity.position.clone();
        return;
      }

      if (stuckTicks >= 16) {
        stuckTicks = 0;
        stuckStrikes++;
        const strafe = strafeRight ? 'right' : 'left';
        strafeRight = !strafeRight;

        bot.setControlState('jump', true);
        bot.setControlState(strafe, true);
        jumpPulseUntil = Date.now() + 250;
        setTimeout(() => bot?.setControlState(strafe, false), 250);

        if (stuckStrikes >= 3) {
          stuckStrikes = 0;
          lastFollowGoalPos = null;
          bot.pathfinder.setGoal(null);
        }
      }
    });

    console.log(`Spawned as ${bot.username} on ${bot.version}!`);
    setTimeout(() => say('GeminiBuddy is ready! Ask me to follow, mine, fight, or equip tools.'), 1500);
  });

  bot.on('chat', async (username, message) => {
    if (!username || username === bot.username || username === 'Server') return;
    if (message?.endsWith(']')) return;
    console.log(`[Chat] ${username}: ${message}`);
    if (chatBusy) return;
    chatBusy = true;

    try {
      const decision = await askGemini(username, message);
      if (decision.reply) {
        say(decision.reply);
        chatHistory.push(`${bot.username}: ${decision.reply}`);
      }

      const targetName = decision.targetPlayer || username;
      const player = findPlayer(targetName);

      switch (decision.action) {
        case 'come': {
          stopFollowing();
          if (!player?.entity) {
            say("I can't see you nearby—are you too far away?");
            break;
          }
          currentMode = `walking to ${targetName}`;
          const { x, y, z } = player.entity.position;
          bot.pathfinder.setGoal(new goals.GoalNear(x, y, z, 2));
          break;
        }
        case 'follow': {
          if (!player?.entity) {
            say("I can't see you nearby to follow!");
            break;
          }
          startFollowing(targetName);
          break;
        }
        case 'stop': {
          stopFollowing();
          stopGuarding();
          currentMode = 'idle';
          bot.pathfinder.setGoal(null);
          break;
        }
        case 'mine': {
          stopFollowing();
          bot.pathfinder.setGoal(null);
          mineBlocks(decision.blockName || 'oak_log', decision.count || 4);
          break;
        }
        case 'attack': {
          attackEntity(decision.mobName || '');
          break;
        }
        case 'guard': {
          stopGuarding();
          startFollowing(targetName);
          guardTimer = setInterval(() => {
            if (!combatBusy) attackEntity('');
          }, 2000);
          break;
        }
        case 'equip': {
          const q = (decision.itemName || '').toLowerCase();
          const item = sortByTier(bot.inventory.items().filter((i) => i.name.includes(q)))[0];
          if (!item) {
            say(`I don't have a "${decision.itemName}" in my inventory.`);
          } else {
            await equipItem(item);
          }
          break;
        }
        case 'drop': {
          stopFollowing();
          const item = bot.inventory.items().find((i) =>
            i.name.includes((decision.itemName || '').toLowerCase())
          );
          if (!item) {
            say("I don't have that in my inventory.");
            break;
          }
          if (player?.entity) {
            await bot.pathfinder.goto(
              new goals.GoalNear(
                player.entity.position.x,
                player.entity.position.y,
                player.entity.position.z,
                2
              )
            );
          }
          await bot.tossStack(item);
          say(`Dropped ${item.name}!`);
          break;
        }
        case 'run_command': {
          const cmd = (decision.command || '').replace(/^\/+/, '').trim();
          if (SAFE_CMD_PREFIXES.some((p) => cmd.toLowerCase().startsWith(p))) {
            bot.chat(`/${cmd}`);
          }
          break;
        }
      }
    } catch (err) {
      console.error('Gemini error:', err.message);
    } finally {
      chatBusy = false;
    }
  });

  bot.on('kicked', (reason) => console.log('Kicked:', reason));
  bot.on('error', (err) => console.error('Bot error:', err.message));
  bot.on('end', () => {
    stopFollowing();
    stopGuarding();
    currentMode = 'idle';
    console.log('Disconnected. Reconnecting in 15s...');
    setTimeout(startBot, 15000);
  });
}

startBot();
