#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { VERSION } = require('../server-plugin/core.cjs');
function install(root = process.cwd()) {
  root = path.resolve(root);
  if (!fs.existsSync(path.join(root, 'src/endpoints/chats.js'))) throw new Error('SillyTavern 폴더에서 실행해 주세요.');
  const configPath = path.join(root, 'config.yaml');
  if (!fs.existsSync(configPath)) throw new Error('config.yaml이 없습니다. 실리태번을 한 번 실행한 뒤 설치해 주세요.');
  const yaml = createRequire(path.join(root, 'package.json'))('yaml');
  const configRaw = fs.readFileSync(configPath, 'utf8');
  const config = yaml.parseDocument(configRaw);
  if (config.errors.length) throw new Error('config.yaml에 오류가 있어 변경하지 않았습니다.');
  const pluginRoot = path.join(root, 'plugins');
  const destination = path.join(pluginRoot, 'chat-safe');
  const marker = '.chat-safe-managed';
  if (fs.existsSync(destination) && (!fs.existsSync(path.join(destination, marker)) || fs.lstatSync(destination).isSymbolicLink())) {
    throw new Error('plugins/chat-safe에 다른 설치가 있습니다. 덮어쓰지 않았습니다.');
  }
  fs.mkdirSync(pluginRoot, { recursive: true });
  const stage = fs.mkdtempSync(path.join(pluginRoot, '.chat-safe-install-'));
  const previous = path.join(pluginRoot, '.chat-safe-previous-' + Date.now());
  const configTemp = configPath + '.chat-safe-' + process.pid;
  let moved = false, activated = false;
  try {
    for (const file of ['index.cjs', 'core.cjs']) fs.copyFileSync(path.join(__dirname, '../server-plugin', file), path.join(stage, file));
    fs.writeFileSync(path.join(stage, marker), 'Chat Safe installer managed\n', { mode: 0o600 });
    config.set('enableServerPlugins', true);
    fs.writeFileSync(configTemp, String(config), { mode: 0o600, flag: 'wx' });
    // Keep the exact previous configuration before enabling plugins.
    fs.writeFileSync(configPath + '.chat-safe-backup-' + Date.now(), configRaw, { mode: 0o600, flag: 'wx' });
    if (fs.existsSync(destination)) { fs.renameSync(destination, previous); moved = true; }
    fs.renameSync(stage, destination); activated = true;
    fs.renameSync(configTemp, configPath);
    // Only our own previous code directory, never chat data.
    if (moved) fs.rmSync(previous, { recursive: true });
    console.log('챗 세이프 서버 보호 설치 완료. 실리태번 서버를 재시작해 주세요.');
    console.log(`확장 설정에서 “서버 저장 보호 작동 중 · ${VERSION}”을 확인해 주세요.`);
  } catch (error) {
    if (activated) fs.rmSync(destination, { recursive: true, force: true });
    if (moved && fs.existsSync(previous)) fs.renameSync(previous, destination);
    throw error;
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
    fs.rmSync(configTemp, { force: true });
  }
}
module.exports = { install };
if (require.main === module) {
  try { install(process.argv[2]); }
  catch (error) { console.error('설치하지 못했습니다: ' + error.message); process.exitCode = 1; }
}
