import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const envPath = path.join(__dirname, '.env');

const rl = readline.createInterface({ input, output });

try {
  console.log('\n=== GeminiBuddy Bot Setup ===\n');
  const host = (await rl.question('Aternos Server Address (e.g. myserver.aternos.me): ')).trim();
  const port = (await rl.question('Server Port (press Enter to auto-detect Aternos SRV): ')).trim();
  const username = (await rl.question('Bot Name (press Enter for GeminiBuddy): ')).trim() || 'GeminiBuddy';
  const version = (await rl.question('Minecraft Java Version (press Enter to auto-detect): ')).trim();
  const apiKey = (await rl.question('Gemini API Key (from aistudio.google.com): ')).trim();

  if (!host || !apiKey) {
    console.error('\nError: Server Address and Gemini API Key are required.');
    process.exit(1);
  }

  const envContent =
    [
      `MC_HOST=${host}`,
      `MC_PORT=${port}`,
      `MC_USERNAME=${username}`,
      `MC_VERSION=${version}`,
      `GEMINI_API_KEY=${apiKey}`,
      'GEMINI_MODEL=gemini-3.5-flash-lite',
    ].join('\n') + '\n';

  fs.writeFileSync(envPath, envContent, 'utf8');
  console.log(`\nSaved ${envPath}!`);
  console.log('Make sure your Aternos server is Online, then run: node index.js\n');
} finally {
  rl.close();
}
