# mc-gemini-bot

AI Minecraft player powered by **Google Gemini** and **ghast** (Rust bot engine with native `26.1`–`26.4` support, vanilla-exact physics/pathfinding, and automatic inventory tool/weapon equipping). Works with **Minecraft Bedrock on Android/iOS** via an Aternos **PaperMC + GeyserMC + ViaVersion** server.

## 1. Aternos Server Setup
1. Create a **Java Edition → PaperMC** server on Aternos (`26.1`–`26.4`).
2. Under **Plugins**, install **GeyserMC** (includes Floodgate) and **ViaVersion**.
3. Under **Options**, enable **Cracked** (keep your server private or enable Whitelist after testing).
4. Start the server, then join from Minecraft Bedrock on your phone using `yourserver.aternos.me` on port **`19132`**.

## 2. Run the Bot in GitHub Codespaces
The Rust bot automatically reads your existing `bot/.env` (or `bot-rs/.env`):
```bash
cd bot-rs
cargo run --release
```
If you're in an older Codespace without Rust installed yet, run this once first:
```bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y && source "$HOME/.cargo/env"
```

## Chat Examples
- *"Hey Gemini, follow me!"*
- *"Come here"*
- *"Mine 10 stone"* (automatically equips your best pickaxe from inventory)
- *"Fight the zombie"* (automatically equips your best sword/axe from inventory)
- *"Drop the cobblestone"*
- *"Stop"*
