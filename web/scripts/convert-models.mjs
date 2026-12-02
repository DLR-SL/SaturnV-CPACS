// Converts the binary STL files written by scripts/export_models.py into
// compressed GLB files for the viewer.
//
//   node scripts/convert-models.mjs [modelDir]      (default: public/models)
//
// STL repeats every vertex once per adjacent triangle (about six times on the
// TiGL meshes) and GitHub Pages serves .stl uncompressed. Welding to indexed
// geometry, quantizing and Meshopt compression (EXT_meshopt_compression)
// shrink the download by roughly an order of magnitude.
//
// The STL face normals are replaced by creased normals: averaged across edges
// flatter than CREASE_ANGLE (smooth shading on the lofted shells), kept
// separate across sharper ones (fin edges, cylinder-to-dome joints). Computing
// them here instead of in the browser saves ~2.5 s of main-thread work on
// load, and vertices on smooth surfaces still weld because their normals are
// bitwise identical.
//
// The STL files and their "file" entries in models.json are left untouched,
// because scripts/render_saturnv.py (Blender) reads them. Each converted entry
// gets an additional "glb" key, which the viewer prefers over "file".

import { readFile, writeFile, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Document, Logger, NodeIO, Primitive } from '@gltf-transform/core'
import { EXTMeshoptCompression, KHRMeshQuantization } from '@gltf-transform/extensions'
import { meshopt, weld } from '@gltf-transform/functions'
import { MeshoptEncoder, MeshoptDecoder } from 'meshoptimizer'
import { BufferAttribute, BufferGeometry } from 'three'
import { toCreasedNormals } from 'three/addons/utils/BufferGeometryUtils.js'

const modelDir = resolve(process.argv[2] ?? 'public/models')

// 16 bit per axis and mesh: about 0.3 mm resolution on the longest component
// (~40 m), finer than the 1 mm export deflection. The default of 14 bit would
// give ~1.2 mm, which is coarser than the few millimetres between some tank
// domes and the surrounding fuselage shell.
const POSITION_BITS = 16

// Edges with a dihedral angle above this stay sharp. Normals are stored with
// 8 bit per component (~0.5 degree), which saves ~2.5 MB against the default
// 10 bit without visible banding.
const CREASE_ANGLE = Math.PI / 6

function readBinaryStl(buffer, name) {
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength)
  const count = view.getUint32(80, true)
  if (buffer.byteLength !== 84 + 50 * count) {
    throw new Error(`${name}: not a binary STL (export_models.py writes binary only)`)
  }
  const positions = new Float32Array(count * 9)
  for (let i = 0; i < count; i++) {
    const offset = 84 + i * 50 + 12 // skip the face normal
    for (let j = 0; j < 9; j++) {
      positions[i * 9 + j] = view.getFloat32(offset + j * 4, true)
    }
  }
  return { positions, count }
}

async function convert(entry, io) {
  const stlPath = join(modelDir, entry.file)
  const { positions, count } = readBinaryStl(await readFile(stlPath), entry.file)
  const stlGeometry = new BufferGeometry()
  stlGeometry.setAttribute('position', new BufferAttribute(positions, 3))
  const creased = toCreasedNormals(stlGeometry, CREASE_ANGLE)

  const doc = new Document().setLogger(new Logger(Logger.Verbosity.WARN))
  const buffer = doc.createBuffer()
  const position = doc
    .createAccessor('POSITION')
    .setType('VEC3')
    .setArray(creased.getAttribute('position').array)
    .setBuffer(buffer)
  const normal = doc
    .createAccessor('NORMAL')
    .setType('VEC3')
    .setArray(creased.getAttribute('normal').array)
    .setBuffer(buffer)
  const prim = doc
    .createPrimitive()
    .setMode(Primitive.Mode.TRIANGLES)
    .setAttribute('POSITION', position)
    .setAttribute('NORMAL', normal)
  const mesh = doc.createMesh(entry.uid).addPrimitive(prim)
  const node = doc.createNode(entry.uid).setMesh(mesh)
  doc.createScene().addChild(node)

  await doc.transform(
    weld(),
    meshopt({ encoder: MeshoptEncoder, level: 'medium', quantizePosition: POSITION_BITS, quantizeNormal: 8 })
  )

  const glbName = entry.file.replace(/\.stl$/i, '') + '.glb'
  await writeFile(join(modelDir, glbName), await io.writeBinary(doc))

  const before = (await stat(stlPath)).size
  const after = (await stat(join(modelDir, glbName))).size
  return { glbName, count, before, after }
}

async function main() {
  await MeshoptEncoder.ready
  await MeshoptDecoder.ready
  const io = new NodeIO()
    .registerExtensions([EXTMeshoptCompression, KHRMeshQuantization])
    .registerDependencies({ 'meshopt.encoder': MeshoptEncoder, 'meshopt.decoder': MeshoptDecoder })

  const manifestPath = join(modelDir, 'models.json')
  const entries = JSON.parse(await readFile(manifestPath, 'utf-8'))

  let totalBefore = 0
  let totalAfter = 0
  for (const entry of entries) {
    const { glbName, count, before, after } = await convert(entry, io)
    entry.glb = glbName
    totalBefore += before
    totalAfter += after
    console.log(
      `  ${glbName.padEnd(36)} ${count.toLocaleString('en').padStart(9)} triangles  ` +
        `${(before / 1e6).toFixed(2).padStart(6)} MB -> ${(after / 1e6).toFixed(2).padStart(5)} MB`
    )
  }

  await writeFile(manifestPath, JSON.stringify(entries, null, 2))
  console.log(
    `Converted ${entries.length} components: ${(totalBefore / 1e6).toFixed(1)} MB STL -> ` +
      `${(totalAfter / 1e6).toFixed(1)} MB GLB (factor ${(totalBefore / totalAfter).toFixed(1)})`
  )
}

await main()
