use std::collections::VecDeque;
use std::net::SocketAddr;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use ghast::entity::EntityClass;
use ghast::ext::pathfinder::Goal;
use ghast::ext::{
    Bot, DigOptions, EntityInfo, Error as ExtError, Event, Ext, ItemMatch, JoinHandle, WhenDone,
    item_name,
};
use ghast::{Account, BlockPos, Client, GameVersion, Interests, Vec3};
use serde::Deserialize;
use serde_json::json;
use tokio::sync::mpsc;

const SAFE_CMD_PREFIXES: &[&str] = &["tp ", "give ", "time ", "weather ", "gamemode ", "effect "];
const TOOL_TIERS: &[&str] = &["netherite", "diamond", "iron", "stone", "wooden", "golden"];

#[derive(Clone, Debug)]
struct Config {
    host: String,
    port: Option<u16>,
    username: String,
    version: GameVersion,
    gemini_key: String,
    gemini_model: String,
}

#[derive(Debug, Deserialize)]
struct GeminiDecision {
    reply: String,
    action: String,
    #[serde(rename = "targetPlayer")]
    target_player: Option<String>,
    #[serde(rename = "blockName")]
    block_name: Option<String>,
    count: Option<i32>,
    #[serde(rename = "mobName")]
    mob_name: Option<String>,
    #[serde(rename = "itemName")]
    item_name: Option<String>,
    command: Option<String>,
}

enum Command {
    Chat { sender: String, message: String },
}

enum BotTask {
    Follow(String),
    Mine { block: String, count: i32 },
    Attack(String),
    Guard(String),
    Stop,
}

fn load_env() {
    for candidate in [".env", "../bot/.env", "bot/.env"] {
        if Path::new(candidate).exists() {
            let _ = dotenvy::from_path(candidate);
            println!("[Config] Loaded {candidate}");
            return;
        }
    }
    let _ = dotenvy::dotenv();
}

fn parse_version(s: &str) -> GameVersion {
    match s.trim() {
        "26.1" | "26.1.1" | "26.1.2" | "" => GameVersion::V26_1,
        "26.2" => GameVersion::V26_2,
        "26.3" => GameVersion::V26_3,
        "26.4" => GameVersion::V26_4,
        other => other.parse().unwrap_or(GameVersion::V26_1),
    }
}

fn load_config() -> Result<Config, String> {
    load_env();
    let host = std::env::var("MC_HOST")
        .unwrap_or_default()
        .trim()
        .to_string();
    let port = std::env::var("MC_PORT")
        .ok()
        .and_then(|v| v.trim().parse::<u16>().ok());
    let username = std::env::var("MC_USERNAME")
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "GeminiBuddy".to_string());
    let version = parse_version(&std::env::var("MC_VERSION").unwrap_or_default());
    let gemini_key = std::env::var("GEMINI_API_KEY")
        .unwrap_or_default()
        .trim()
        .to_string();
    let gemini_model = std::env::var("GEMINI_MODEL")
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "gemini-3.5-flash-lite".to_string());

    if host.is_empty() || gemini_key.is_empty() {
        return Err("Missing MC_HOST or GEMINI_API_KEY in .env (checked .env and ../bot/.env)".into());
    }

    Ok(Config {
        host,
        port,
        username,
        version,
        gemini_key,
        gemini_model,
    })
}

async fn resolve_server_addr(
    http: &reqwest::Client,
    host: &str,
    port: Option<u16>,
) -> Result<(String, u16, SocketAddr), String> {
    let mut target_host = host.to_string();
    let mut target_port = port.unwrap_or(25565);

    if port.is_none() {
        let url = format!("https://dns.google/resolve?name=_minecraft._tcp.{host}&type=SRV");
        if let Ok(resp) = http.get(&url).timeout(Duration::from_secs(5)).send().await
            && let Ok(val) = resp.json::<serde_json::Value>().await
            && let Some(data) = val["Answer"]
                .as_array()
                .and_then(|arr| arr.first())
                .and_then(|a| a["data"].as_str())
        {
            let parts: Vec<&str> = data.split_whitespace().collect();
            if parts.len() == 4
                && let Ok(p) = parts[2].parse::<u16>()
            {
                target_port = p;
                target_host = parts[3].trim_end_matches('.').to_string();
            }
        }
    }

    let addr = {
        let mut addrs = tokio::net::lookup_host((target_host.as_str(), target_port))
            .await
            .map_err(|e| format!("DNS lookup failed for {target_host}:{target_port}: {e}"))?;

        addrs
            .find(|a| a.is_ipv4())
            .ok_or_else(|| format!("No IPv4 address found for {target_host}:{target_port}"))?
    };

    Ok((target_host, target_port, addr))
}

fn parse_chat_line(raw: &str, bot_name: &str) -> Option<(String, String)> {
    let line = raw.trim();
    if line.is_empty() || line.ends_with(']') {
        return None;
    }
    if let Some(rest) = line.strip_prefix('<')
        && let Some((sender, msg)) = rest.split_once('>')
    {
        let sender = sender.trim();
        let msg = msg.trim();
        if !sender.is_empty() && sender != bot_name && sender != "Server" && !msg.is_empty() {
            return Some((sender.to_string(), msg.to_string()));
        }
    }
    None
}

async fn ask_gemini(
    http: &reqwest::Client,
    cfg: &Config,
    status_text: &str,
    history: &[String],
    sender: &str,
    message: &str,
) -> Result<GeminiDecision, String> {
    let mut models = vec![cfg.gemini_model.clone()];
    for m in ["gemini-3.5-flash-lite", "gemini-3.6-flash", "gemini-3.8-flash"] {
        if !models.iter().any(|x| x == m) {
            models.push(m.to_string());
        }
    }

    let prompt = format!(
        "{status_text}\n\nRecent chat:\n{}\n\nLatest message from \"{sender}\": \"{message}\"\n\n\
        Pick a short reply and optional action:\n\
        - \"none\": just talk\n\
        - \"come\": walk to the player once\n\
        - \"follow\": follow the player continuously\n\
        - \"stop\": stop walking, mining, or guarding\n\
        - \"mine\": mine nearby blocks (set blockName like \"oak_log\", \"coal_ore\", \"stone\", \"iron_ore\", \"dirt\", and count 1-16)\n\
        - \"attack\": attack a nearby mob (set mobName like \"zombie\", \"skeleton\", or \"\" for nearest hostile mob)\n\
        - \"guard\": follow player and attack nearby hostile mobs automatically\n\
        - \"equip\": equip an item from inventory (set itemName like \"pickaxe\", \"sword\", \"axe\")\n\
        - \"drop\": walk to player and toss an item from inventory (set itemName)\n\
        - \"run_command\": run a safe OP command without leading '/' (only if asked)",
        history.join("\n")
    );

    let body = json!({
        "system_instruction": {
            "parts": [{
                "text": "You are GeminiBuddy, a helpful, witty AI Minecraft player. Keep replies under 180 characters. For block names use Minecraft IDs like oak_log, stone, coal_ore, iron_ore, dirt, sand."
            }]
        },
        "contents": [{
            "role": "user",
            "parts": [{ "text": prompt }]
        }],
        "generationConfig": {
            "responseMimeType": "application/json",
            "responseSchema": {
                "type": "OBJECT",
                "properties": {
                    "reply": { "type": "STRING" },
                    "action": {
                        "type": "STRING",
                        "enum": ["none", "come", "follow", "stop", "mine", "attack", "guard", "equip", "drop", "run_command"]
                    },
                    "targetPlayer": { "type": "STRING" },
                    "blockName": { "type": "STRING" },
                    "count": { "type": "INTEGER" },
                    "mobName": { "type": "STRING" },
                    "itemName": { "type": "STRING" },
                    "command": { "type": "STRING" }
                },
                "required": ["reply", "action"]
            }
        }
    });

    let mut last_err = String::new();
    for model in models {
        println!("[Gemini] Asking {model}...");
        let url = format!(
            "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={}",
            cfg.gemini_key
        );
        match http
            .post(&url)
            .json(&body)
            .timeout(Duration::from_secs(10))
            .send()
            .await
        {
            Ok(resp) => {
                let status = resp.status();
                let txt = resp.text().await.unwrap_or_default();
                if !status.is_success() {
                    last_err = format!("HTTP {status}: {txt}");
                    eprintln!("[Gemini] {model} failed: {last_err}");
                    continue;
                }
                let parsed: serde_json::Value = serde_json::from_str(&txt)
                    .map_err(|e| format!("Invalid JSON from Gemini: {e}"))?;
                let inner = parsed["candidates"][0]["content"]["parts"][0]["text"]
                    .as_str()
                    .ok_or_else(|| format!("Missing text in Gemini response: {txt}"))?;
                return serde_json::from_str::<GeminiDecision>(inner)
                    .map_err(|e| format!("Invalid decision JSON: {e} ({inner})"));
            }
            Err(e) => {
                last_err = e.to_string();
                eprintln!("[Gemini] {model} error: {last_err}");
            }
        }
    }
    Err(last_err)
}

fn say_chunked(bot: &Bot, text: &str) {
    let clean = text.trim();
    if clean.is_empty() {
        return;
    }
    for chunk in clean.as_bytes().chunks(180).take(2) {
        let s = String::from_utf8_lossy(chunk).trim().to_string();
        if !s.is_empty() {
            println!("[Bot] {s}");
            bot.chat(s);
        }
    }
}

fn resolve_block_names(query: &str) -> Vec<&'static str> {
    let q = query.trim().to_lowercase().replace(' ', "_");
    match q.as_str() {
        "wood" | "log" | "logs" | "tree" => vec![
            "oak_log",
            "birch_log",
            "spruce_log",
            "dark_oak_log",
            "acacia_log",
            "jungle_log",
            "cherry_log",
        ],
        "stone" | "cobble" => vec!["stone", "cobblestone"],
        "iron" => vec!["iron_ore", "deepslate_iron_ore"],
        "coal" => vec!["coal_ore", "deepslate_coal_ore"],
        "diamond" => vec!["diamond_ore", "deepslate_diamond_ore"],
        "gold" => vec!["gold_ore", "deepslate_gold_ore"],
        "copper" => vec!["copper_ore", "deepslate_copper_ore"],
        "dirt" => vec!["dirt", "grass_block"],
        "sand" => vec!["sand", "red_sand"],
        _ => Vec::new(),
    }
}

async fn find_player_fuzzy(bot: &Bot, name: &str) -> Option<EntityInfo> {
    let clean = name.trim_start_matches('.').to_lowercase();
    if let Ok(Some(p)) = bot.player(name).await {
        return Some(p);
    }
    if let Ok(players) = bot
        .find_entities(|e| e.class == EntityClass::Player, 128.0)
        .await
    {
        for p in players {
            if let Some(dn) = p.player_name.as_deref()
                && dn.trim_start_matches('.').to_lowercase() == clean
            {
                return Some(p);
            }
        }
    }
    None
}

async fn equip_best_matching(bot: &Bot, query: &str) -> Result<bool, ExtError> {
    let q = query.trim().to_lowercase();
    for tier in TOOL_TIERS {
        let candidate = format!("{tier}_{q}");
        if bot.count(candidate.as_str()).await? > 0 {
            bot.equip(candidate.as_str()).await?;
            println!("[Tool] Equipped {candidate}");
            return Ok(true);
        }
    }
    let pred = ItemMatch::Pred(Arc::new(move |stack| {
        // Check display/registry name via debug or known match
        let _ = stack;
        true
    }));
    // Direct registry name match if exact
    if bot.count(q.as_str()).await? > 0 {
        bot.equip(q.as_str()).await?;
        println!("[Tool] Equipped {q}");
        return Ok(true);
    }
    let _ = pred;
    Ok(false)
}

async fn equip_best_weapon(bot: &Bot) -> Result<bool, ExtError> {
    for kind in ["sword", "axe"] {
        if equip_best_matching(bot, kind).await? {
            return Ok(true);
        }
    }
    Ok(false)
}

async fn get_status_summary(bot: &Bot, mode: &str) -> String {
    let ver = bot.version();
    let mode_str = mode.to_string();
    let mode_fallback = mode_str.clone();
    bot.with(move |ctx| {
        let pose = ctx.pose();
        let health = ctx.health();
        let inv = ctx.inventory();
        let mut items = Vec::new();
        for idx in 0..inv.slot_count() {
            if let Some(s) = inv.slot(idx) {
                let name = item_name(ver, s.id());
                if !name.is_empty() && name != "unknown" {
                    items.push(format!("{name}x{} (slot {idx})", s.count()));
                }
            }
        }
        let held = inv
            .hotbar(usize::from(ctx.held_slot()))
            .map(|s| item_name(ver, s.id()))
            .filter(|n| !n.is_empty() && *n != "unknown")
            .unwrap_or("empty");
        format!(
            "Bot status:\n- Health: {:.0}/20, Food: {}/20\n- Held item: {held}\n- Position: {:.0}, {:.0}, {:.0}\n- Current task: {mode_str}\n- Inventory: {}",
            health.health,
            health.food,
            pose.pos.x,
            pose.pos.y,
            pose.pos.z,
            if items.is_empty() { "empty".to_string() } else { items.into_iter().take(12).collect::<Vec<_>>().join(", ") }
        )
    })
    .await
    .unwrap_or_else(|_| format!("Current task: {mode_fallback}"))
}

async fn run_mine_task(bot: &Bot, block_query: &str, count: i32) {
    let target_count = count.clamp(1, 16) as usize;
    let aliases = resolve_block_names(block_query);
    let exact = block_query.trim().to_lowercase().replace(' ', "_");

    let positions: Vec<BlockPos> = if !aliases.is_empty() {
        let mut found = Vec::new();
        for name in aliases {
            if let Ok(mut list) = bot.find_blocks(name, 40.0, target_count).await {
                found.append(&mut list);
                if found.len() >= target_count {
                    break;
                }
            }
        }
        found.truncate(target_count);
        found
    } else {
        bot.find_blocks(exact.as_str(), 40.0, target_count)
            .await
            .unwrap_or_default()
    };

    if positions.is_empty() {
        say_chunked(bot, &format!("I couldn't find any {block_query} nearby."));
        return;
    }

    let mut mined = 0usize;
    let mut dig_opts = DigOptions::default();
    dig_opts.best_tool = true;
    dig_opts.from_inventory = true;

    for pos in positions {
        if let Err(e) = bot.goto(Goal::reach([pos.x, pos.y, pos.z])).await {
            eprintln!("[Mine] Could not reach {pos:?}: {e}");
            continue;
        }
        if let Err(e) = bot.dig_with(pos, dig_opts.clone()).await {
            eprintln!("[Mine] Dig failed at {pos:?}: {e}");
            continue;
        }
        mined += 1;
        let _ = bot
            .goto(Goal::Near {
                pos: [pos.x, pos.y, pos.z],
                radius: 1.5,
            })
            .await;
    }

    say_chunked(
        bot,
        &if mined > 0 {
            format!("Done! Mined {mined} {block_query}.")
        } else {
            format!("Couldn't reach or mine any {block_query}.")
        },
    );
}

async fn run_attack_task(bot: &Bot, mob_query: &str) {
    let q = mob_query.trim().to_lowercase();
    let q_clone = q.clone();
    let target = bot
        .nearest_entity(
            move |e| {
                if e.class != EntityClass::Mob {
                    return false;
                }
                let n = e.name.to_lowercase();
                if q_clone.is_empty() {
                    const HOSTILES: &[&str] = &[
                        "zombie", "skeleton", "creeper", "spider", "enderman", "witch",
                        "pillager", "vindicator", "drowned", "husk", "stray", "phantom",
                        "slime", "blaze", "ghast", "hoglin", "piglin", "wither", "bogged",
                        "breeze",
                    ];
                    HOSTILES.iter().any(|h| n.contains(h))
                } else {
                    n.contains(&q_clone)
                }
            },
            24.0,
        )
        .await
        .ok()
        .flatten();

    let Some(mob) = target else {
        if !q.is_empty() {
            say_chunked(bot, &format!("I don't see any {mob_query} nearby."));
        }
        return;
    };

    let _ = equip_best_weapon(bot).await;
    for _ in 0..16 {
        let Ok(Some(cur)) = bot.entity(mob.id).await else {
            break;
        };
        let pos = bot.pose().pos;
        let dist = ((pos.x - cur.pos.x).powi(2) + (pos.y - cur.pos.y).powi(2) + (pos.z - cur.pos.z).powi(2)).sqrt();
        if dist > 28.0 {
            break;
        }
        if dist > 2.8 {
            let _ = bot
                .goto(Goal::Near {
                    pos: [cur.pos.x.floor() as i32, cur.pos.y.floor() as i32, cur.pos.z.floor() as i32],
                    radius: 2.0,
                })
                .await;
        } else {
            let _ = bot.look_at(Vec3::new(cur.pos.x, cur.pos.y + 1.0, cur.pos.z)).await;
            let _ = bot.attack(cur.id).await;
            bot.wait_ticks(12).await;
        }
    }
}

async fn run_session(cfg: &Config, http: &reqwest::Client) -> Result<(), String> {
    let (target_host, target_port, addr) = resolve_server_addr(http, &cfg.host, cfg.port).await?;
    println!(
        "Connecting to {} ({target_host}:{target_port} / {addr}) as {} on {:?}...",
        cfg.host, cfg.username, cfg.version
    );

    let cfg_clone = cfg.clone();
    let http_clone = http.clone();

    let mut ext = Ext::new(move |bot| {
        let cfg = cfg_clone.clone();
        let http = http_clone.clone();
        async move {
            println!("Spawned as {}!", cfg.username);
            bot.wait_ticks(20).await;
            say_chunked(&bot, "GeminiBuddy is online! Ask me to follow, mine, fight, or equip tools.");

            let (chat_tx, mut chat_rx) = mpsc::unbounded_channel::<Command>();
            let mut events = bot.events();
            let bot_name = cfg.username.clone();

            let _reader = bot.spawn(async move {
                while let Some(ev) = events.recv().await {
                    if let Event::Chat(msg) = ev {
                        let plain = msg.plain();
                        if let Some((sender, text)) = parse_chat_line(&plain, &bot_name) {
                            println!("[Chat] {sender}: {text}");
                            let _ = chat_tx.send(Command::Chat {
                                sender,
                                message: text,
                            });
                        }
                    }
                }
            });

            let (ai_tx, mut ai_rx) = mpsc::unbounded_channel::<(String, Result<GeminiDecision, String>)>();
            let mut history: VecDeque<String> = VecDeque::new();
            let mut current_mode = String::from("idle");
            let mut active_task: Option<JoinHandle<()>> = None;
            let mut ai_busy = false;

            loop {
                tokio::select! {
                    Some(Command::Chat { sender, message }) = chat_rx.recv() => {
                        history.push_back(format!("{sender}: {message}"));
                        if history.len() > 12 {
                            history.pop_front();
                        }
                        if ai_busy {
                            continue;
                        }
                        ai_busy = true;
                        let status_text = get_status_summary(&bot, &current_mode).await;
                        let hist_vec: Vec<String> = history.iter().cloned().collect();
                        let http_c = http.clone();
                        let cfg_c = cfg.clone();
                        let tx_c = ai_tx.clone();
                        let sender_c = sender.clone();

                        tokio::spawn(async move {
                            let res = ask_gemini(&http_c, &cfg_c, &status_text, &hist_vec, &sender_c, &message).await;
                            let _ = tx_c.send((sender_c, res));
                        });
                    }
                    Some((sender, res)) = ai_rx.recv() => {
                        ai_busy = false;
                        match res {
                            Err(err) => eprintln!("Gemini error: {err}"),
                            Ok(decision) => {
                                if !decision.reply.trim().is_empty() {
                                    say_chunked(&bot, &decision.reply);
                                    history.push_back(format!("{}: {}", cfg.username, decision.reply));
                                    if history.len() > 12 {
                                        history.pop_front();
                                    }
                                }

                                let target_player = decision
                                    .target_player
                                    .as_deref()
                                    .filter(|s| !s.trim().is_empty())
                                    .unwrap_or(&sender)
                                    .to_string();

                                let task_cmd = match decision.action.as_str() {
                                    "come" => {
                                        if let Some(p) = find_player_fuzzy(&bot, &target_player).await {
                                            if let Some(h) = active_task.take() { h.abort(); }
                                            current_mode = format!("walking to {target_player}");
                                            let b = bot.clone();
                                            let tp = target_player.clone();
                                            active_task = Some(bot.spawn(async move {
                                                let goal = Goal::Near {
                                                    pos: [p.pos.x.floor() as i32, p.pos.y.floor() as i32, p.pos.z.floor() as i32],
                                                    radius: 2.0,
                                                };
                                                if let Err(e) = b.goto(goal).await {
                                                    say_chunked(&b, &format!("Couldn't reach {tp}: {e}"));
                                                }
                                            }));
                                        } else {
                                            say_chunked(&bot, "I can't see you nearby!");
                                        }
                                        None
                                    }
                                    "follow" => Some(BotTask::Follow(target_player)),
                                    "stop" => Some(BotTask::Stop),
                                    "mine" => Some(BotTask::Mine {
                                        block: decision.block_name.unwrap_or_else(|| "oak_log".into()),
                                        count: decision.count.unwrap_or(4),
                                    }),
                                    "attack" => Some(BotTask::Attack(decision.mob_name.unwrap_or_default())),
                                    "guard" => Some(BotTask::Guard(target_player)),
                                    "equip" => {
                                        let item_q = decision.item_name.unwrap_or_else(|| "pickaxe".into());
                                        match equip_best_matching(&bot, &item_q).await {
                                            Ok(true) => {}
                                            Ok(false) => say_chunked(&bot, &format!("I don't have a {item_q} in my inventory.")),
                                            Err(e) => say_chunked(&bot, &format!("Equip failed: {e}")),
                                        }
                                        None
                                    }
                                    "drop" => {
                                        if let Some(h) = active_task.take() { h.abort(); }
                                        let item_q = decision.item_name.unwrap_or_default().to_lowercase();
                                        if let Some(p) = find_player_fuzzy(&bot, &target_player).await {
                                            let _ = bot.goto(Goal::Near {
                                                pos: [p.pos.x.floor() as i32, p.pos.y.floor() as i32, p.pos.z.floor() as i32],
                                                radius: 2.0,
                                            }).await;
                                        }
                                        let ver = bot.version();
                                        let found_name = bot.with(move |ctx| {
                                            let inv = ctx.inventory();
                                            for idx in 0..inv.slot_count() {
                                                if let Some(stack) = inv.slot(idx) {
                                                    let name = item_name(ver, stack.id());
                                                    if !name.is_empty()
                                                        && name != "unknown"
                                                        && name.to_lowercase().contains(&item_q)
                                                    {
                                                        return Some(name.to_string());
                                                    }
                                                }
                                            }
                                            None
                                        }).await.ok().flatten();

                                        match found_name {
                                            Some(name) => match bot.toss(name.as_str()).await {
                                                Ok(n) => say_chunked(&bot, &format!("Dropped {n} {name}!")),
                                                Err(e) => say_chunked(&bot, &format!("Couldn't drop {name}: {e}")),
                                            },
                                            None => say_chunked(&bot, "I don't have that in my inventory."),
                                        }
                                        None
                                    }
                                    "run_command" => {
                                        let cmd = decision.command.unwrap_or_default();
                                        let clean = cmd.trim().trim_start_matches('/');
                                        if SAFE_CMD_PREFIXES.iter().any(|p| clean.to_lowercase().starts_with(p)) {
                                            bot.chat(format!("/{clean}"));
                                        }
                                        None
                                    }
                                    _ => None,
                                };

                                if let Some(cmd) = task_cmd {
                                    if let Some(h) = active_task.take() {
                                        h.abort();
                                    }
                                    match cmd {
                                        BotTask::Stop => {
                                            current_mode = "idle".into();
                                        }
                                        BotTask::Follow(tp) => {
                                            current_mode = format!("following {tp}");
                                            let b = bot.clone();
                                            active_task = Some(bot.spawn(async move {
                                                loop {
                                                    if let Some(p) = find_player_fuzzy(&b, &tp).await {
                                                        let _ = b.follow_path(p.id, 2.5).await;
                                                    }
                                                    b.wait_ticks(20).await;
                                                }
                                            }));
                                        }
                                        BotTask::Mine { block, count } => {
                                            current_mode = format!("mining {block}");
                                            let b = bot.clone();
                                            active_task = Some(bot.spawn(async move {
                                                run_mine_task(&b, &block, count).await;
                                            }));
                                        }
                                        BotTask::Attack(mob) => {
                                            current_mode = format!("fighting {mob}");
                                            let b = bot.clone();
                                            active_task = Some(bot.spawn(async move {
                                                run_attack_task(&b, &mob).await;
                                            }));
                                        }
                                        BotTask::Guard(tp) => {
                                            current_mode = format!("guarding {tp}");
                                            let b = bot.clone();
                                            active_task = Some(bot.spawn(async move {
                                                loop {
                                                    run_attack_task(&b, "").await;
                                                    if let Some(p) = find_player_fuzzy(&b, &tp).await {
                                                        let pos = b.pose().pos;
                                                        let dist = ((pos.x - p.pos.x).powi(2) + (pos.z - p.pos.z).powi(2)).sqrt();
                                                        if dist > 4.0 {
                                                            let _ = b.goto(Goal::Near {
                                                                pos: [p.pos.x.floor() as i32, p.pos.y.floor() as i32, p.pos.z.floor() as i32],
                                                                radius: 2.5,
                                                            }).await;
                                                        }
                                                    }
                                                    b.wait_ticks(20).await;
                                                }
                                            }));
                                        }
                                    }
                                }
                            }
                        }
                    }
                    else => break,
                }
            }

            Ok::<(), ExtError>(())
        }
    })
    .interests(Interests::CHAT | Interests::ENTITIES | Interests::PLAYER_LIST)
    .auto_respawn(true)
    .interrupt_on_teleport(false)
    .when_done(WhenDone::Stay);

    let account = Account::offline(&cfg.username).map_err(|e| format!("Invalid username: {e}"))?;
    let target = ghast::connect::TargetAddr::new(&target_host, target_port)
        .map_err(|e| format!("Invalid server address {target_host}:{target_port}: {e}"))?;
    let client = Client::new(target, cfg.version, account).login_timeout(Duration::from_secs(30));
    client.run(&mut ext).await.map_err(|e| format!("Client error: {e}"))?;
    if let Some(Err(e)) = ext.result() {
        return Err(format!("Bot error: {e}"));
    }
    Ok(())
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let cfg = match load_config() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(1);
        }
    };

    let http = reqwest::Client::new();
    loop {
        if let Err(e) = run_session(&cfg, &http).await {
            eprintln!("{e}");
        }
        println!("Reconnecting in 15s...");
        tokio::time::sleep(Duration::from_secs(15)).await;
    }
}
