import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import mineflayer from 'mineflayer';
import pathfinderPkg from 'mineflayer-pathfinder';
import collectBlockPkg from 'mineflayer-collectblock';
import toolPkg from 'mineflayer-tool';
import { GoogleGenAI, Type } from '@google/genai';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '.env') });

const { pathfinder, Movements, goals } = pathfinderPkg;
const collectBlock = collectBlockPkg.plugin;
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

let bot = null;
let chatBusy = false;
let currentMode = 'idle';
let followTargetName = null;
let followTimer = null;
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
  if (followTimer) {
    clearInterval(followTimer);
    followTimer = null;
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

    if (dist > 32) {
      bot.pathfinder.setGoal(null);
      bot.chat(`/tp @s ${player.username}`);
      return;
    }

    if (dist > 2.5) {
      bot.pathfinder.setGoal(new goals.GoalNear(pPos.x, pPos.y, pPos.z, 2));
    } else {
      bot.pathfinder.setGoal(null);
    }
  };

  tickFollow();
  followTimer = setInterval(tickFollow, 1000);
}

const TOOL_TIERS = ['wooden', 'golden', 'stone', 'iron', 'diamond', 'netherite'];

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
  try {
    if (bot.tool) {
      await bot.tool.equipForBlock(block, { requireHarvest: false });
    }
  } catch {
    // Fallback to manual inventory check below
  }

  const suffix = getPreferredToolSuffix(block.name);
  if (!suffix) return;

  const matching = bot.inventory
    .items()
    .filter((i) => i.name.endsWith(suffix))
    .sort((a, b) => {
      const ta = TOOL_TIERS.findIndex((t) => a.name.startsWith(t));
      const tb = TOOL_TIERS.findIndex((t) => b.name.startsWith(t));
      return tb - ta;
    });

  if (matching.length > 0 && bot.heldItem?.type !== matching[0].type) {
    try {
      await bot.equip(matching[0], 'hand');
      console.log(`[Tool] Equipped ${matching[0].name} for ${block.name}`);
    } catch (err) {
      console.warn(`[Tool] Failed to equip ${matching[0].name}: ${err.message}`);
    }
  }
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
  const positions = bot.findBlocks({ matching: ids, maxDistance: 48, count: maxCount });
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

      await equipBestToolFor(block);
      try {
        await bot.collectBlock.collect(block);
        collected++;
      } catch (err) {
        console.warn(`[Mine] Skipped block at ${pos}: ${err.message}`);
      }
    }
    say(collected > 0 ? `Done! Collected ${collected} ${blockQuery}.` : `Couldn't reach any ${blockQuery}.`);
  } finally {
    if (currentMode === `mining ${blockQuery}`) currentMode = 'idle';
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
      .slice(0, 10)
      .map((i) => `${i.name}x${i.count}`)
      .join(', ') || 'empty';

  const pos = bot.entity?.position;
  const posStr = pos ? `${Math.round(pos.x)}, ${Math.round(pos.y)}, ${Math.round(pos.z)}` : 'unknown';

  const prompt = `
Bot status:
- Health: ${Math.round(bot.health ?? 20)}/20, Food: ${Math.round(bot.food ?? 20)}/20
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
- "stop": stop walking or mining
- "mine": mine nearby blocks (set blockName like "oak_log", "coal_ore", "cobblestone", "iron_ore", "dirt", and count 1-16)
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
              'You are GeminiBuddy, a helpful, witty AI Minecraft player. Keep replies under 180 characters. For block names use Minecraft IDs like oak_log, cobblestone, coal_ore, iron_ore, dirt, sand.',
            responseMimeType: 'application/json',
            responseJsonSchema: {
              type: Type.OBJECT,
              properties: {
                reply: { type: Type.STRING },
                action: {
                  type: Type.STRING,
                  enum: ['none', 'come', 'follow', 'stop', 'mine', 'drop', 'run_command'],
                },
                targetPlayer: { type: Type.STRING },
                blockName: { type: Type.STRING },
                count: { type: Type.INTEGER },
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
  bot.loadPlugin(collectBlock);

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

    // Stuck-recovery helper while pathfinding
    let lastPos = bot.entity.position.clone();
    let stuckTicks = 0;
    let stuckStrikes = 0;
    let strafeRight = true;

    bot.on('physicsTick', () => {
      if (!bot.pathfinder.isMoving()) {
        stuckTicks = 0;
        stuckStrikes = 0;
        lastPos = bot.entity.position.clone();
        return;
      }

      if (bot.entity.position.distanceTo(lastPos) < 0.05) {
        stuckTicks++;
      } else {
        stuckTicks = 0;
        stuckStrikes = 0;
        lastPos = bot.entity.position.clone();
        return;
      }

      if (bot.entity.isInWater) {
        bot.setControlState('jump', true);
        setTimeout(() => bot?.setControlState('jump', false), 200);
        return;
      }

      if (stuckTicks >= 18) {
        stuckTicks = 0;
        stuckStrikes++;
        const strafe = strafeRight ? 'right' : 'left';
        strafeRight = !strafeRight;

        bot.setControlState('jump', true);
        bot.setControlState(strafe, true);
        setTimeout(() => {
          bot?.setControlState('jump', false);
          bot?.setControlState(strafe, false);
        }, 300);

        if (stuckStrikes >= 3) {
          stuckStrikes = 0;
          bot.pathfinder.setGoal(null);
        }
      }
    });

    console.log(`Spawned as ${bot.username} on ${bot.version}!`);
    setTimeout(() => say('GeminiBuddy is here! Ask me to follow, come, or mine blocks.'), 1500);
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
    currentMode = 'idle';
    console.log('Disconnected. Reconnecting in 15s...');
    setTimeout(startBot, 15000);
  });
}

startBot();
