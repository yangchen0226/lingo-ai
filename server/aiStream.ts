import type { Response } from 'express';
import type { IncomingMessage } from 'node:http';
import { modelResponseJson } from './aiModelService';

export type StreamEvent = 'meta' | 'step' | 'thinking' | 'delta' | 'done' | 'error';
export interface WikiRetrievalStep { id:string; type:'wiki_index'|'wiki_search'|'wiki_read'|'wiki_links'|'source_read'; label:string; target?:string; summary?:string }
export function openSse(res: Response) {
  res.set({'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-cache, no-transform',Connection:'keep-alive','X-Accel-Buffering':'no'});
  res.flushHeaders();
  const isClosed = () => res.destroyed || res.writableEnded;
  const timer = setInterval(() => { if (!isClosed()) res.write(': ping\n\n'); }, 15000);
  res.once('close', () => clearInterval(timer));
  return { isClosed, send(event: StreamEvent, data: unknown) { if (!isClosed()) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); }, close() { clearInterval(timer); if (!isClosed()) res.end(); } };
}

const tags = ['<think>', '</think>', '<thinking>', '</thinking>'];
export class ThinkSplitter {
  private depth = 0;
  private pending = '';
  push(chunk: string) {
    let input = this.pending + chunk;
    this.pending = '';
    const output = {thinking:'', content:''};
    while (input) {
      const index = input.indexOf('<');
      output[this.depth ? 'thinking' : 'content'] += index < 0 ? input : input.slice(0, index);
      if (index < 0) break;
      input = input.slice(index);
      const prefix = input.slice(0, 11).toLowerCase();
      const tag = tags.find(tag => prefix.startsWith(tag));
      if (tag) {
        this.depth = tag[1] === '/' ? Math.max(0, this.depth - 1) : this.depth + 1;
        input = input.slice(tag.length);
      } else if (tags.some(tag => tag.startsWith(prefix))) {
        this.pending = input;
        break;
      } else {
        output[this.depth ? 'thinking' : 'content'] += '<';
        input = input.slice(1);
      }
    }
    return output;
  }
  flush() {
    const output = {thinking:'', content:''};
    if (this.depth === 0) output.content = this.pending;
    else if (!tags.some(tag => tag.startsWith('</') && tag.startsWith(this.pending.toLowerCase()))) output.thinking = this.pending;
    this.pending = '';
    this.depth = 0;
    return output;
  }
}

type Fragments = {thinking:string; content:string};
export function splitMessage(message: any): Fragments {
  const splitter = new ThinkSplitter();
  const split = splitter.push(typeof message?.content === 'string' ? message.content : '');
  const tail = splitter.flush();
  return {thinking: reasoning(message) + split.thinking + tail.thinking, content: split.content + tail.content};
}

function reasoning(delta: any): string {
  return typeof delta?.reasoning_content === 'string' ? delta.reasoning_content : typeof delta?.reasoning === 'string' ? delta.reasoning : '';
}

export async function consumeModelStream(response: IncomingMessage, signal: AbortSignal, emit: (parts: Fragments) => void, onTool?:(calls:unknown)=>void) {
  const limit = 4 * 1024 * 1024;
  if (response.headers['content-type']?.toLowerCase().includes('application/json')) {
    const data = await modelResponseJson(response, signal, limit);
    onTool?.(data?.choices?.[0]?.message?.tool_calls);
    emit(splitMessage(data?.choices?.[0]?.message));
    return data?.usage;
  }
  const splitter = new ThinkSplitter();
  const decoder = new TextDecoder();
  let pending = '', received = 0, finished = false, done = false, drainExpired = false, usage;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  const line = (raw: string) => {
    if (!raw.startsWith('data:')) return false;
    const value = raw.slice(5).trim();
    if (!value) return false;
    if (value === '[DONE]') return true;
    const data = JSON.parse(value);
    if (data.error) throw new Error('Upstream stream error');
    if (data.usage) usage = data.usage;
    const choice = data.choices?.[0];
    if (choice?.finish_reason) finished = true;
    onTool?.(choice?.delta?.tool_calls);
    const parts = splitter.push(typeof choice?.delta?.content === 'string' ? choice.delta.content : '');
    emit({...parts, thinking: reasoning(choice?.delta) + parts.thinking});
    return false;
  };
  try {
    for await (const chunk of response) {
      signal.throwIfAborted();
      if (done) continue;
      received += chunk.length;
      if (received > limit) throw new Error('Upstream stream too large');
      pending += decoder.decode(chunk, {stream:true});
      let newline;
      while ((newline = pending.indexOf('\n')) !== -1) {
        const complete = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        if (!line(complete)) continue;
        finished = done = true;
        emit(splitter.flush());
        pending = '';
        drainTimer = setTimeout(() => {
          drainExpired = true;
          response.destroy();
        }, 250);
        break;
      }
    }
  } catch (error) {
    if (!drainExpired) throw error;
  } finally {
    clearTimeout(drainTimer);
  }
  signal.throwIfAborted();
  if (!done) {
    if (line(pending + decoder.decode())) finished = true;
    emit(splitter.flush());
  }
  if (!finished) throw new Error('Incomplete upstream stream');
  return usage;
}
