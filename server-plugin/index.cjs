'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const { createProtection, VERSION } = require('./core.cjs');
const info = { id: 'chat-safe', name: 'Chat Safe', description: 'Reject chat resets and preserve pre-write recovery snapshots.' };
const routes = ['/get', '/save', '/delete', '/rename', '/group/get', '/group/save', '/group/delete'];
const installed = [];
async function init(router) {
  const root = process.cwd();
  const file = path.join(root, 'src/endpoints/chats.js');
  if (!fs.existsSync(file)) throw new Error('Chat Safe: SillyTavern root not found; start from the SillyTavern directory.');
  const { router: chats } = await import(pathToFileURL(file).href);
  const targets = routes.map(route => {
    const layer = chats?.stack?.find(item => item.route?.path === route && item.route.methods.post);
    const handler = layer?.route?.stack?.at(-1);
    if (!handler || typeof handler.handle !== 'function') throw new Error('Chat Safe: unsupported chat route: ' + route);
    if (handler.handle.chatSafe) throw new Error('Chat Safe server plugin already installed.');
    return { route, handler, original: handler.handle };
  });
  const protection = createProtection();
  for (const entry of targets) {
    const wrapped = protection.wrap(entry.route, entry.original);
    wrapped.chatSafe = true;
    entry.handler.handle = wrapped;
    installed.push({ ...entry, wrapped });
  }
  router.get('/status', (req, res) => {
    if (!req.user?.profile?.handle) return res.sendStatus(401);
    res.json({ version: VERSION, active: installed.every(e => e.handler.handle === e.wrapped), routes, snapshots: 'before-write', retention: 'manual', identityDiagnostics: true });
  });
  router.post('/snapshots', protection.list);
  router.post('/download', protection.download);
  console.log('[Chat Safe] ' + VERSION + ': chat read/save/delete protection active.');
}
function exit() {
  for (const entry of installed.splice(0)) if (entry.handler.handle === entry.wrapped) entry.handler.handle = entry.original;
}
module.exports = { info, init, exit };
