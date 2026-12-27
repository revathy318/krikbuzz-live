const { load } = require('./config');
const { createApp } = require('./app');

async function main() {
  const app = await createApp(load());
  const port = await app.start();
  console.log(`Krikbuzz Live on http://localhost:${port} (LLM ${app.llmEnabled ? 'on' : 'off: using templates and rules'})`);
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, async () => { await app.stop(); process.exit(0); });
  }
}
main().catch((err) => { console.error(err); process.exit(1); });
