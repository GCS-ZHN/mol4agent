/**
 * Geometry helpers for `mol_measure`.
 *
 * Mol* draws the authoritative measurement, but its command result only says
 * the measurement was added. The adapters report a small, model-facing value
 * from the residue centres returned by the same live viewer, so the tool can
 * return a distance/angle instead of only "added". The maths is harness-neutral
 * and lives here so every adapter uses the same implementation.
 *
 * @module @gcszhn/mol4agent-core/measure
 */
import type { InspectResult } from './protocol.ts'

export interface Point {
  readonly x: number
  readonly y: number
  readonly z: number
}

/** Average centre of the residues an inspection returned. */
export function centerOf(result: InspectResult): Point | undefined {
  const rows = result.residueRows
  if (rows === undefined || rows.length === 0) return undefined
  let x = 0
  let y = 0
  let z = 0
  for (const row of rows) {
    x += row.x
    y += row.y
    z += row.z
  }
  return { x: x / rows.length, y: y / rows.length, z: z / rows.length }
}

export function distance(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
}

export function angle(a: Point, b: Point, c: Point): number {
  const ab = subtract(a, b)
  const cb = subtract(c, b)
  return degrees(Math.acos(clamp(dot(ab, cb) / (norm(ab) * norm(cb)))))
}

export function dihedral(a: Point, b: Point, c: Point, d: Point): number {
  const b1 = subtract(b, a)
  const b2 = subtract(c, b)
  const b3 = subtract(d, c)
  const n1 = cross(b1, b2)
  const n2 = cross(b2, b3)
  const m = cross(n1, normalize(b2))
  return degrees(Math.atan2(dot(m, n2), dot(n1, n2)))
}

export function measurementValue(
  kind: 'distance' | 'angle' | 'dihedral',
  centers: readonly Point[],
): number | undefined {
  if (kind === 'distance') {
    const [a, b] = centers
    return a !== undefined && b !== undefined ? distance(a, b) : undefined
  }
  if (kind === 'angle') {
    const [a, b, c] = centers
    return a !== undefined && b !== undefined && c !== undefined ? angle(a, b, c) : undefined
  }
  const [a, b, c, d] = centers
  return a !== undefined && b !== undefined && c !== undefined && d !== undefined
    ? dihedral(a, b, c, d)
    : undefined
}

export function measurementUnit(kind: 'distance' | 'angle' | 'dihedral'): string {
  return kind === 'distance' ? 'A' : 'degrees'
}

function subtract(a: Point, b: Point): Point {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z }
}

function dot(a: Point, b: Point): number {
  return a.x * b.x + a.y * b.y + a.z * b.z
}

function cross(a: Point, b: Point): Point {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  }
}

function norm(a: Point): number {
  return Math.hypot(a.x, a.y, a.z)
}

function normalize(a: Point): Point {
  const length = norm(a)
  return length === 0 ? { x: 0, y: 0, z: 0 } : { x: a.x / length, y: a.y / length, z: a.z / length }
}

function degrees(radians: number): number {
  return (radians * 180) / Math.PI
}

function clamp(value: number): number {
  return Math.max(-1, Math.min(1, value))
}
