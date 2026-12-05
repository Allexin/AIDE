import React, { useEffect, useRef, useState } from 'react'
import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js'
import { MTLLoader } from 'three/examples/jsm/loaders/MTLLoader.js'
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js'
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js'
import { PLYLoader } from 'three/examples/jsm/loaders/PLYLoader.js'
import { getFileExtension } from '../../../../shared/mediaTypes'

export interface Model3DViewerProps {
  url: string
  fileName: string
}

interface ModelStats {
  meshes: number
  triangles: number
  vertices: number
  animations: number
}

interface LoadedModel {
  root: THREE.Object3D
  animations: THREE.AnimationClip[]
}

const ctrlBtnStyle: React.CSSProperties = {
  background: '#252526',
  border: '1px solid #454545',
  borderRadius: 3,
  color: '#cccccc',
  fontSize: 11,
  padding: '2px 7px',
  cursor: 'pointer'
}

const activeCtrlBtnStyle: React.CSSProperties = {
  ...ctrlBtnStyle,
  background: '#0e639c',
  borderColor: '#0e639c',
  color: '#ffffff'
}

function disposeObject3D(obj: THREE.Object3D): void {
  obj.traverse((child) => {
    const mesh = child as THREE.Mesh
    if (mesh.geometry) {
      mesh.geometry.dispose()
    }
    const mat = mesh.material
    if (Array.isArray(mat)) {
      for (const m of mat) disposeMaterial(m)
    } else if (mat) {
      disposeMaterial(mat)
    }
  })
}

function disposeMaterial(mat: THREE.Material): void {
  for (const value of Object.values(mat)) {
    if (value && typeof value === 'object' && 'isTexture' in value && value.isTexture) {
      ;(value as THREE.Texture).dispose()
    }
  }
  mat.dispose()
}

function computeStats(root: THREE.Object3D, animationCount: number): ModelStats {
  let meshes = 0
  let triangles = 0
  let vertices = 0
  root.traverse((child) => {
    if ((child as THREE.Mesh).isMesh) {
      meshes++
      const geom = (child as THREE.Mesh).geometry
      if (geom) {
        const pos = geom.getAttribute('position')
        if (pos) vertices += pos.count
        if (geom.index) {
          triangles += Math.floor(geom.index.count / 3)
        } else if (pos) {
          triangles += Math.floor(pos.count / 3)
        }
      }
    } else if ((child as THREE.Points).isPoints) {
      meshes++
      const pos = (child as THREE.Points).geometry?.getAttribute('position')
      if (pos) vertices += pos.count
    }
  })
  return { meshes, triangles, vertices, animations: animationCount }
}

function createDefaultMaterial(vertexColors = false): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({
    color: vertexColors ? 0xffffff : 0xb8c4d0,
    roughness: 0.45,
    metalness: 0.15,
    vertexColors,
    side: THREE.DoubleSide
  })
}

function baseDirUrl(fileUrl: string): string {
  const clean = fileUrl.split('?')[0]
  const slash = clean.lastIndexOf('/')
  return slash >= 0 ? clean.slice(0, slash + 1) : clean
}

function extractMtlLib(objText: string): string | null {
  const match = /^\s*mtllib\s+(.+?)\s*$/m.exec(objText)
  return match ? match[1].trim() : null
}

async function loadModelByExtension(url: string, ext: string): Promise<LoadedModel> {
  if (ext === 'glb' || ext === 'gltf') {
    const loader = new GLTFLoader()
    const gltf = await loader.loadAsync(url)
    return { root: gltf.scene, animations: gltf.animations ?? [] }
  }

  if (ext === 'obj') {
    const res = await fetch(url)
    if (!res.ok) throw new Error(`Failed to fetch OBJ (${res.status})`)
    const objText = await res.text()
    const objLoader = new OBJLoader()
    const mtlLib = extractMtlLib(objText)
    if (mtlLib) {
      try {
        const dir = baseDirUrl(url)
        const mtlLoader = new MTLLoader()
        mtlLoader.setResourcePath(dir)
        mtlLoader.setPath(dir)
        const materials = await mtlLoader.loadAsync(mtlLib)
        materials.preload()
        objLoader.setMaterials(materials)
      } catch {
        // Missing or unreadable MTL is non-fatal; render with default material.
      }
    }
    const group = objLoader.parse(objText)
    if (!mtlLib) {
      const fallback = createDefaultMaterial()
      group.traverse((child) => {
        if ((child as THREE.Mesh).isMesh) {
          ;(child as THREE.Mesh).material = fallback
        }
      })
    }
    return { root: group, animations: [] }
  }

  if (ext === 'stl') {
    const loader = new STLLoader()
    const geometry = await loader.loadAsync(url)
    if (!geometry.getAttribute('normal')) geometry.computeVertexNormals()
    const hasColors = geometry.hasAttribute('color')
    const mesh = new THREE.Mesh(geometry, createDefaultMaterial(hasColors))
    return { root: mesh, animations: [] }
  }

  if (ext === 'fbx') {
    const loader = new FBXLoader()
    const group = await loader.loadAsync(url)
    return { root: group, animations: group.animations ?? [] }
  }

  if (ext === 'ply') {
    const loader = new PLYLoader()
    const geometry = await loader.loadAsync(url)
    const hasColors = geometry.hasAttribute('color')
    const hasFaces = geometry.index !== null && geometry.index.count > 0
    if (hasFaces) {
      if (!geometry.getAttribute('normal')) geometry.computeVertexNormals()
      const mesh = new THREE.Mesh(geometry, createDefaultMaterial(hasColors))
      return { root: mesh, animations: [] }
    }
    const pointsMat = new THREE.PointsMaterial({
      size: 0.02,
      sizeAttenuation: true,
      color: hasColors ? 0xffffff : 0x9cdcfe,
      vertexColors: hasColors
    })
    return { root: new THREE.Points(geometry, pointsMat), animations: [] }
  }

  throw new Error(`Unsupported 3D format: .${ext}`)
}

function setWireframe(root: THREE.Object3D, enabled: boolean): void {
  root.traverse((child) => {
    const mesh = child as THREE.Mesh
    if (!mesh.isMesh) return
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
    for (const m of mats) {
      if (m && 'wireframe' in m) {
        ;(m as THREE.MeshStandardMaterial).wireframe = enabled
      }
    }
  })
}

function formatCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}K`
  return n.toLocaleString('en-US')
}

export default function Model3DViewer({ url, fileName }: Model3DViewerProps): React.ReactElement {
  const containerRef = useRef<HTMLDivElement>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [stats, setStats] = useState<ModelStats | null>(null)
  const [wireframe, setWireframeState] = useState(false)
  const [showGrid, setShowGrid] = useState(true)
  const [showAxes, setShowAxes] = useState(false)
  const [autoRotate, setAutoRotate] = useState(false)
  const [playing, setPlaying] = useState(true)

  const sceneStateRef = useRef<{
    modelRoot: THREE.Object3D | null
    grid: THREE.GridHelper | null
    axes: THREE.AxesHelper | null
    controls: OrbitControls | null
    camera: THREE.PerspectiveCamera | null
    defaultCamPos: THREE.Vector3
    defaultTarget: THREE.Vector3
    playing: boolean
  }>({
    modelRoot: null,
    grid: null,
    axes: null,
    controls: null,
    camera: null,
    defaultCamPos: new THREE.Vector3(3, 2, 3),
    defaultTarget: new THREE.Vector3(0, 0, 0),
    playing: true
  })

  // Sync interactive toggle states to the live Three.js scene
  useEffect(() => {
    const root = sceneStateRef.current.modelRoot
    if (root) setWireframe(root, wireframe)
  }, [wireframe])

  useEffect(() => {
    if (sceneStateRef.current.grid) sceneStateRef.current.grid.visible = showGrid
  }, [showGrid])

  useEffect(() => {
    if (sceneStateRef.current.axes) sceneStateRef.current.axes.visible = showAxes
  }, [showAxes])

  useEffect(() => {
    if (sceneStateRef.current.controls) sceneStateRef.current.controls.autoRotate = autoRotate
  }, [autoRotate])

  useEffect(() => {
    sceneStateRef.current.playing = playing
  }, [playing])

  const resetCamera = (): void => {
    const { camera, controls, defaultCamPos, defaultTarget } = sceneStateRef.current
    if (!camera || !controls) return
    camera.position.copy(defaultCamPos)
    controls.target.copy(defaultTarget)
    controls.update()
  }

  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    let disposed = false
    let rafId = 0
    let mixer: THREE.AnimationMixer | null = null
    let renderer: THREE.WebGLRenderer | null = null
    let pmrem: THREE.PMREMGenerator | null = null
    let envTarget: THREE.WebGLRenderTarget | null = null
    let controls: OrbitControls | null = null
    let loadedRoot: THREE.Object3D | null = null

    setLoading(true)
    setError(null)
    setStats(null)

    const width = Math.max(container.clientWidth, 1)
    const height = Math.max(container.clientHeight, 1)

    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false })
    } catch (err) {
      setLoading(false)
      setError(err instanceof Error ? err.message : 'WebGL is not available.')
      return
    }

    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
    renderer.setSize(width, height)
    renderer.toneMapping = THREE.ACESFilmicToneMapping
    renderer.toneMappingExposure = 1.0
    renderer.outputColorSpace = THREE.SRGBColorSpace
    renderer.domElement.style.display = 'block'
    renderer.domElement.style.width = '100%'
    renderer.domElement.style.height = '100%'
    container.appendChild(renderer.domElement)

    const scene = new THREE.Scene()
    scene.background = new THREE.Color(0x1a1a1d)

    pmrem = new THREE.PMREMGenerator(renderer)
    const roomEnv = new RoomEnvironment()
    envTarget = pmrem.fromScene(roomEnv, 0.04)
    roomEnv.dispose()
    scene.environment = envTarget.texture

    const hemiLight = new THREE.HemisphereLight(0xffffff, 0x333340, 0.75)
    scene.add(hemiLight)

    const keyLight = new THREE.DirectionalLight(0xffffff, 1.35)
    keyLight.position.set(5, 10, 7)
    scene.add(keyLight)

    const fillLight = new THREE.DirectionalLight(0xaaccff, 0.45)
    fillLight.position.set(-6, 4, -5)
    scene.add(fillLight)

    const camera = new THREE.PerspectiveCamera(45, width / height, 0.01, 1000)
    camera.position.set(3, 2, 3)

    controls = new OrbitControls(camera, renderer.domElement)
    controls.enableDamping = true
    controls.dampingFactor = 0.08
    controls.autoRotate = autoRotate
    controls.autoRotateSpeed = 1.8

    const grid = new THREE.GridHelper(10, 20, 0x44444a, 0x2d2d32)
    grid.visible = showGrid
    scene.add(grid)

    const axes = new THREE.AxesHelper(2)
    axes.visible = showAxes
    scene.add(axes)

    sceneStateRef.current.grid = grid
    sceneStateRef.current.axes = axes
    sceneStateRef.current.controls = controls
    sceneStateRef.current.camera = camera
    sceneStateRef.current.modelRoot = null

    const clock = new THREE.Clock()

    const animate = (): void => {
      if (disposed || !renderer || !controls) return
      rafId = requestAnimationFrame(animate)
      const dt = clock.getDelta()
      if (mixer && sceneStateRef.current.playing) {
        mixer.update(dt)
      }
      controls.update()
      renderer.render(scene, camera)
    }
    animate()

    const resizeObserver = new ResizeObserver((entries) => {
      if (disposed || !renderer) return
      const entry = entries[0]
      if (!entry) return
      const w = Math.max(Math.floor(entry.contentRect.width), 1)
      const h = Math.max(Math.floor(entry.contentRect.height), 1)
      camera.aspect = w / h
      camera.updateProjectionMatrix()
      renderer.setSize(w, h)
    })
    resizeObserver.observe(container)

    const ext = getFileExtension(fileName)
    loadModelByExtension(url, ext)
      .then(({ root, animations }) => {
        if (disposed) {
          disposeObject3D(root)
          return
        }

        // Compute bounding box and center model on X/Z, resting on Y = 0
        const box = new THREE.Box3().setFromObject(root)
        const size = new THREE.Vector3()
        const center = new THREE.Vector3()
        box.getSize(size)
        box.getCenter(center)

        const maxDim = Math.max(size.x, size.y, size.z)
        const radius = maxDim > 0 && Number.isFinite(maxDim) ? maxDim : 1

        if (Number.isFinite(center.x) && Number.isFinite(box.min.y) && Number.isFinite(center.z)) {
          root.position.x -= center.x
          root.position.y -= box.min.y
          root.position.z -= center.z
        }

        // Adjust point size for point clouds proportional to model scale
        root.traverse((child) => {
          if ((child as THREE.Points).isPoints) {
            const mat = (child as THREE.Points).material as THREE.PointsMaterial
            if (mat && 'size' in mat) mat.size = Math.max(radius * 0.006, 0.002)
          }
        })

        loadedRoot = root
        scene.add(root)
        sceneStateRef.current.modelRoot = root
        setWireframe(root, wireframe)

        // Scale grid & axes to match the model
        const gridScale = Math.max(radius * 0.25, 0.05)
        grid.scale.setScalar(gridScale)
        axes.scale.setScalar(Math.max(radius * 0.4, 0.1))

        // Frame camera nicely on the model
        const target = new THREE.Vector3(0, (Number.isFinite(size.y) ? size.y : 1) * 0.45, 0)
        const fovRad = THREE.MathUtils.degToRad(camera.fov)
        const dist = (radius / (2 * Math.tan(fovRad / 2))) * 1.65
        const camPos = new THREE.Vector3(
          target.x + dist * 0.72,
          target.y + dist * 0.45,
          target.z + dist * 0.72
        )

        camera.near = Math.max(radius * 0.001, 0.001)
        camera.far = Math.max(radius * 200, 1000)
        camera.position.copy(camPos)
        camera.updateProjectionMatrix()

        if (controls) {
          controls.target.copy(target)
          controls.minDistance = radius * 0.05
          controls.maxDistance = radius * 25
          controls.update()
        }

        sceneStateRef.current.defaultCamPos.copy(camPos)
        sceneStateRef.current.defaultTarget.copy(target)

        if (animations.length > 0) {
          mixer = new THREE.AnimationMixer(root)
          for (const clip of animations) {
            mixer.clipAction(clip).play()
          }
        }

        setStats(computeStats(root, animations.length))
        setLoading(false)
      })
      .catch((err) => {
        if (disposed) return
        setLoading(false)
        setError(err instanceof Error ? err.message : 'Failed to load 3D model.')
      })

    return () => {
      disposed = true
      cancelAnimationFrame(rafId)
      resizeObserver.disconnect()
      if (mixer) {
        mixer.stopAllAction()
        mixer = null
      }
      if (loadedRoot) {
        scene.remove(loadedRoot)
        disposeObject3D(loadedRoot)
        loadedRoot = null
      }
      grid.geometry.dispose()
      if (Array.isArray(grid.material)) grid.material.forEach((m) => m.dispose())
      else grid.material.dispose()
      axes.geometry.dispose()
      if (Array.isArray(axes.material)) axes.material.forEach((m) => m.dispose())
      else axes.material.dispose()
      controls?.dispose()
      envTarget?.dispose()
      pmrem?.dispose()
      if (renderer) {
        renderer.dispose()
        if (renderer.domElement.parentNode === container) {
          container.removeChild(renderer.domElement)
        }
      }
      sceneStateRef.current.modelRoot = null
      sceneStateRef.current.grid = null
      sceneStateRef.current.axes = null
      sceneStateRef.current.controls = null
      sceneStateRef.current.camera = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, fileName])

  return (
    <div
      style={{
        width: '100%',
        height: '100%',
        position: 'relative',
        overflow: 'hidden',
        background: '#1a1a1d',
        userSelect: 'none'
      }}
    >
      <div ref={containerRef} style={{ width: '100%', height: '100%' }} />

      {loading && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: 'rgba(26, 26, 29, 0.75)',
            color: '#cccccc',
            fontSize: 13,
            pointerEvents: 'none'
          }}
        >
          Loading 3D model…
        </div>
      )}

      {error && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 8,
            background: '#1a1a1d',
            color: '#f48771',
            fontSize: 13,
            padding: 24,
            textAlign: 'center'
          }}
        >
          <div>Failed to load 3D model.</div>
          <div style={{ fontSize: 11, color: '#999999', maxWidth: 460, wordBreak: 'break-word' }}>
            {error}
          </div>
        </div>
      )}

      {/* Model stats & hint (bottom-left) */}
      {!error && (
        <div
          style={{
            position: 'absolute',
            left: 12,
            bottom: 12,
            display: 'flex',
            flexDirection: 'column',
            gap: 2,
            background: 'rgba(30, 30, 30, 0.85)',
            border: '1px solid #3d3d3d',
            borderRadius: 4,
            padding: '4px 8px',
            fontSize: 11,
            color: '#aaaaaa',
            pointerEvents: 'none'
          }}
        >
          {stats && (
            <div style={{ color: '#cccccc' }}>
              {stats.meshes} {stats.meshes === 1 ? 'mesh' : 'meshes'}
              {stats.triangles > 0 ? ` · ${formatCount(stats.triangles)} tris` : ''}
              {` · ${formatCount(stats.vertices)} verts`}
              {stats.animations > 0 ? ` · ${stats.animations} anim` : ''}
            </div>
          )}
          <div style={{ fontSize: 10, color: '#858585' }}>
            Drag: orbit · Right-drag: pan · Scroll: zoom
          </div>
        </div>
      )}

      {/* View controls (bottom-right) */}
      {!error && (
        <div
          style={{
            position: 'absolute',
            right: 12,
            bottom: 12,
            display: 'flex',
            alignItems: 'center',
            gap: 4,
            background: 'rgba(30, 30, 30, 0.9)',
            border: '1px solid #3d3d3d',
            borderRadius: 4,
            padding: '4px 6px'
          }}
        >
          {stats && stats.animations > 0 && (
            <button
              title={playing ? 'Pause animation' : 'Play animation'}
              style={playing ? activeCtrlBtnStyle : ctrlBtnStyle}
              onClick={() => setPlaying((p) => !p)}
            >
              {playing ? 'Pause' : 'Play'}
            </button>
          )}
          <button
            title="Toggle wireframe"
            style={wireframe ? activeCtrlBtnStyle : ctrlBtnStyle}
            onClick={() => setWireframeState((w) => !w)}
          >
            Wire
          </button>
          <button
            title="Toggle floor grid"
            style={showGrid ? activeCtrlBtnStyle : ctrlBtnStyle}
            onClick={() => setShowGrid((g) => !g)}
          >
            Grid
          </button>
          <button
            title="Toggle coordinate axes"
            style={showAxes ? activeCtrlBtnStyle : ctrlBtnStyle}
            onClick={() => setShowAxes((a) => !a)}
          >
            Axes
          </button>
          <button
            title="Toggle auto-rotation"
            style={autoRotate ? activeCtrlBtnStyle : ctrlBtnStyle}
            onClick={() => setAutoRotate((r) => !r)}
          >
            Spin
          </button>
          <button title="Reset camera view" style={ctrlBtnStyle} onClick={resetCamera}>
            Reset
          </button>
        </div>
      )}
    </div>
  )
}
