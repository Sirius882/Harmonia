import { readFileSync } from 'node:fs';
import path from 'node:path';

let cachedRoot;
let cachedIdentities;

export function loadLocalIdentities(root) {
  const file = path.join(root, 'config/local-identities.json');
  let raw = {};
  try {
    raw = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('config/local-identities.json must be a JSON object');
  }
  const value = Object.freeze({
    githubUser: typeof raw.githubUser === 'string' ? raw.githubUser.trim() : '',
  });
  cachedRoot = root;
  cachedIdentities = value;
  return value;
}

export function getLocalIdentities(root) {
  if (cachedIdentities && (!root || root === cachedRoot)) return cachedIdentities;
  if (!root) throw new Error('Local identities not initialized');
  return loadLocalIdentities(root);
}
