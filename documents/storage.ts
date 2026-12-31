import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, join, resolve, sep } from 'node:path'
import { home } from '../core/store'

export function storageRoot(): string {
  return process.env.BOARD_HOME || home
}

export function originalsDir(): string {
  return join(storageRoot(), 'originals')
}

export function packetsDir(packetId: string): string {
  return join(storageRoot(), 'packets', safeSegment(packetId))
}

export function safeSegment(input: string): string {
  const cleaned = input
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^[_.-]+|[_.-]+$/g, '')
  if (!cleaned) {
    throw new Error('Invalid path segment')
  }
  return cleaned.slice(0, 120)
}

export function sanitizeFileSegment(input: string, fallback = 'segment', maxLen = 40): string {
  const cleaned = input
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '')
    .slice(0, maxLen)
    .replace(/[_-]+$/g, '')
  return cleaned || fallback
}

export function sanitizeFileName(name: string, fallbackExt = ''): string {
  const base = basename(name.replace(/\\/g, '/'))
  const dot = base.lastIndexOf('.')
  const stem = dot > 0 ? base.slice(0, dot) : base
  const ext = dot > 0 ? base.slice(dot).toLowerCase().replace(/[^a-z0-9.]/g, '') : fallbackExt
  return `${sanitizeFileSegment(stem, 'document', 80)}${ext}`
}

export function resolveInside(dir: string, name: string): string {
  const root = resolve(dir)
  if (!name || name.includes('/') || name.includes('\\') || name.includes('..') || name.includes('\0')) {
    throw new Error('Invalid file name')
  }
  const full = resolve(root, name)
  if (!full.startsWith(root + sep)) {
    throw new Error('Path traversal blocked')
  }
  return full
}

export function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex')
}

export function writeOriginal(fileId: string, ext: string, bytes: Uint8Array): string {
  const dir = originalsDir()
  mkdirSync(dir, { recursive: true })
  const safeExt = ext.toLowerCase().replace(/[^a-z0-9.]/g, '')
  const fileName = `${safeSegment(fileId)}${safeExt}`
  const target = resolveInside(dir, fileName)
  if (!existsSync(target)) {
    writeFileSync(target, bytes, { flag: 'wx' })
  }
  return fileName
}

export function deleteOriginal(storedName: string | undefined): void {
  if (!storedName) return
  try {
    const target = resolveInside(originalsDir(), storedName)
    if (existsSync(target)) {
      unlinkSync(target)
    }
  } catch {
    // Ignore missing or already-removed original files.
  }
}

export function writeImmutablePacketFile(packetId: string, name: string, bytes: Uint8Array): string {
  const dir = packetsDir(packetId)
  mkdirSync(dir, { recursive: true })
  const target = resolveInside(dir, name)
  writeFileSync(target, bytes, { flag: 'wx' })
  return target
}

export function readPacketFile(packetId: string, name: string): Uint8Array | null {
  try {
    const target = resolveInside(packetsDir(packetId), name)
    if (!existsSync(target)) return null
    return readFileSync(target)
  } catch {
    return null
  }
}
