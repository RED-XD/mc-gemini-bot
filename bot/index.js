import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import mineflayer from 'mineflayer';
import pathfinderPkg from 'mineflayer-pathfinder';
import collectBlockPkg from 'mineflayer-collectblock';
import { GoogleGenAI, Type } from '@google/genai';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '.env') });

const { pathfinder, Movements, goals } = pathfinderPkg;
const collectBlock = collectBlockPkg.plugin;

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

  const blocks = positions.map((p) => bot.blockAt(p)).filter(Boolean);
  currentMode = `mining ${blockQuery}`;
  try {
    await bot.collectBlock.collect(blocks);
    say(`Done! Collected ${blocks.length} ${blockQuery}.`);
  } catch (err) {
    say(`Stopped mining ${blockQuery}: ${err.message}`);
  } finally {
    currentMode = 'idle';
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
  bot.loadPlugin(collectBlock);

  bot.once('spawn', () => {
    const movements = new Movements(bot);
    movements.canDig = false; // Walk & jump over terrain instead of getting stuck digging
    movements.allow1by1towers = false;
    movements.allowParkour = true;
    movements.allowSprinting = true;
    movements.canOpenDoors = true;
    movements.maxDropDown = 4;
    bot.pathfinder.setMovements(movements);

    // Auto-jump when pathfinding hits a 1-block ledge, water, or stalls against a block
    let lastPos = bot.entity.position.clone();
    let stuckTicks = 0;
    let jumpCooldown = 0;

    bot.on('physicsTick', () => {
      if (jumpCooldown > 0) jumpCooldown--;
      if (!bot.pathfinder.isMoving()) {
        stuckTicks = 0;
        lastPos = bot.entity.position.clone();
        return;
      }

      const moved = bot.entity.position.distanceTo(lastPos);
      if (moved < 0.05) {
        stuckTicks++;
      } else {
        stuckTicks = 0;
        lastPos = bot.entity.position.clone();
      }

      const inWater = bot.entity.isInWater;
      const hitWall = bot.entity.isCollidedHorizontally;
      if (jumpCooldown === 0 && (hitWall || inWater || stuckTicks >= 10)) {
        bot.setControlState('jump', true);
        jumpCooldown = 8;
        setTimeout(() => bot?.setControlState('jump', false), 250);
        stuckTicks = 0;
      }
    });

    console.log(`Spawned as ${bot.username} on ${bot.version}!`);
    setTimeout(() => say('GeminiBuddy is here! Ask me to follow, come, or mine blocks.'), 1500);
  });

  bot.on('chat', async (username, message) => {
    if (!username || username === bot.username || username === 'Server') return;
    if (message?.endsWith(']')) return; // Ignore server OP/gamemode notices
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
          currentMode = `following ${targetName}`;
          bot.pathfinder.setGoal(new goals.GoalFollow(player.entity, 2), true);
          break;
        }
        case 'stop': {
          currentMode = 'idle';
          bot.pathfinder.setGoal(null);
          break;
        }
        case 'mine': {
          bot.pathfinder.setGoal(null);
          mineBlocks(decision.blockName || 'oak_log', decision.count || 4);
          break;
        }
        case 'drop': {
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
    currentMode = 'idle';
    console.log('Disconnected. Reconnecting in 15s...');
    setTimeout(startBot, 15000);
  });
}

startBot();
