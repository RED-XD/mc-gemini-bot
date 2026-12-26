# mc-gemini-bot

AI Minecraft player powered by **Google Gemini** (`@google/genai`) and **Mineflayer** (`mineflayer` + `mineflayer-pathfinder` + `mineflayer-collectblock`). Works with **Minecraft Bedrock on Android/iOS** via an Aternos **PaperMC + GeyserMC + ViaVersion** server.

## 1. Aternos Server Setup
1. Create a **Java Edition → PaperMC** server on Aternos (recommended version: **`1.21.11`** or **`26.1.2`**).
2. Under **Plugins**, install **GeyserMC** (includes Floodgate) and **ViaVersion**.
3. Under **Options**, enable **Cracked** (keep your server private or enable Whitelist after testing).
4. Start the server, then join from Minecraft Bedrock on your phone using `yourserver.aternos.me` on port **`19132`**.

## 2. Run the Bot in GitHub Codespaces
```bash
cd bot
npm install
node setup.mjs
node index.js
```

## Chat Examples
- *"Hey Gemini, follow me!"*
- *"Come here"*
- *"Mine 5 wood"*
- *"Drop the oak_log"*
- *"Stop"*

