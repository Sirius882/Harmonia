import { memoryForPrompt } from '../../../lib/memory-prompt.mjs';
import { livingMemoryPrompt, livingMemoryActive } from '../../../lib/livingmemory.mjs';

export function titleMemory(text, config) {
  let memory;
  try { memory = JSON.parse(text); } catch { return text; }
  if (!Array.isArray(memory?.facts) || !Array.isArray(memory.todos)) return text;
  return JSON.stringify(livingMemoryActive(config.root) ? livingMemoryPrompt(memory) : memoryForPrompt(memory));
}
