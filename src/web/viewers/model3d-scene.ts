import {
  ACESFilmicToneMapping,
  Box3,
  CanvasTexture,
  Color,
  DirectionalLight,
  DoubleSide,
  Group,
  HalfFloatType,
  HemisphereLight,
  type InstancedMesh,
  type Intersection,
  Matrix3,
  Mesh,
  MeshBasicMaterial,
  MeshNormalMaterial,
  MeshStandardMaterial,
  OrthographicCamera,
  PerspectiveCamera,
  PlaneGeometry,
  PMREMGenerator,
  Raycaster,
  RepeatWrapping,
  RingGeometry,
  Scene,
  ShaderMaterial,
  ShadowMaterial,
  Spherical,
  SRGBColorSpace,
  Texture,
  Vector2,
  Vector3,
  VSMShadowMap,
  WebGLRenderer,
  WebGLRenderTarget,
  type Material,
  type Object3D,
} from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';

export type Surface = 'material' | 'clay' | 'normals' | 'uv';
export type Point = [number, number, number];
/** `left` is the model left of the wipe or the split. */
export type Side = 'main' | 'left';
/** `wipe` stacks both models in one view, `split` gives each its own half of the canvas. */
export type CompareMode = 'wipe' | 'split';

export interface Hit {
  point: Point;
  side: Side;
}

interface Part {
  mesh: Mesh;
  original: Material | Material[];
  wire: Mesh;
  hasUv: boolean;
  glass: boolean;
}

interface Model {
  root: Object3D;
  parts: Part[];
  box: Box3;
  /** The outermost vertices: enough to frame the real silhouette and its shadow. */
  hull: Vector3[];
  line: MeshBasicMaterial;
  triangles: number;
}

export interface ModelInfo {
  size: Point;
  triangles: number;
  withoutUv: number;
}

/** Procedural UV checker: numbered 8x8 cells make flips, seams and stretching visible. */
function checkerTexture(): CanvasTexture {
  const cells = 8;
  const px = 1024;
  const cell = px / cells;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = px;
  const g = canvas.getContext('2d')!;
  g.font = `700 ${cell * 0.34}px Consolas, monospace`;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  for (let y = 0; y < cells; y++) {
    for (let x = 0; x < cells; x++) {
      const dark = (x + y) % 2 === 0;
      g.fillStyle = dark ? '#1b2634' : '#dfe8f0';
      g.fillRect(x * cell, y * cell, cell, cell);
      g.fillStyle = dark ? `hsl(${(x / cells) * 300} 80% 66%)` : `hsl(${(x / cells) * 300} 75% 34%)`;
      g.fillText(`${'ABCDEFGH'[y]}${x + 1}`, (x + 0.5) * cell, (y + 0.5) * cell);
    }
  }
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.wrapS = texture.wrapT = RepeatWrapping;
  texture.flipY = false;
  texture.anisotropy = 8;
  return texture;
}

function gridMaterial(): ShaderMaterial {
  return new ShaderMaterial({
    transparent: true,
    depthWrite: false,
    side: DoubleSide,
    uniforms: { cell: { value: 1 }, reach: { value: 1 }, tint: { value: new Color('#80bfe8') }, strength: { value: 0.2 }, foot: { value: new Vector2(1, 1) }, contact: { value: null }, pool: { value: 0.1 } },
    vertexShader: 'varying vec3 vWorld; void main(){ vec4 w = modelMatrix * vec4(position, 1.0); vWorld = w.xyz - modelMatrix[3].xyz; gl_Position = projectionMatrix * viewMatrix * w; }',
    fragmentShader: `
      uniform float cell; uniform float reach; uniform vec3 tint; uniform float strength; uniform vec2 foot; uniform sampler2D contact; uniform float pool; varying vec3 vWorld;
      void main(){
        vec2 p = vWorld.xz / cell;
        vec2 d = abs(fract(p - 0.5) - 0.5) / max(fwidth(p), vec2(1e-5));
        float line = 1.0 - min(min(d.x, d.y), 1.0);
        float fade = 1.0 - smoothstep(reach * 0.25, reach, length(vWorld.xz));
        // The footprint keeps the model grounded in every surface mode. From below it would hide the model.
        vec2 under = vWorld.xz / foot;
        float shade = gl_FrontFacing && max(abs(under.x), abs(under.y)) < 1.0 ? texture2D(contact, under * 0.5 + 0.5).r * 0.72 : 0.0;
        float ink = line * fade * strength;
        // A pool of light on the studio floor. It fades to nothing well inside the plane, so no edge shows.
        float glow = 1.0 - smoothstep(0.0, reach * 0.62, length(vWorld.xz));
        float light = glow * glow * pool;
        float alpha = shade + (ink + light * (1.0 - ink)) * (1.0 - shade);
        vec3 lit = (tint * ink + vec3(0.86, 0.93, 1.0) * light * (1.0 - ink)) * (1.0 - shade);
        gl_FragColor = vec4(lit / max(alpha, 1e-4), alpha);
      }`,
  });
}

/** Catches the key shadow, and fades out before the plane ends. */
function floorMaterial(): ShadowMaterial {
  const material = new ShadowMaterial({ opacity: 0.46, color: '#04070b', depthWrite: false });
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('void main() {', 'varying vec2 vPlane;\nvoid main() {\nvPlane = position.xy * 2.0;');
    shader.fragmentShader = shader.fragmentShader
      .replace('void main() {', 'varying vec2 vPlane;\nvoid main() {')
      .replace('1.0 - getShadowMask()', '(1.0 - getShadowMask()) * (1.0 - smoothstep(0.18, 0.62, length(vPlane)))');
  };
  return material;
}

/** How close each part comes to the floor, seen from below. */
function footprintMaterial(): ShaderMaterial {
  return new ShaderMaterial({
    side: DoubleSide,
    uniforms: { ground: { value: 0 }, height: { value: 1 } },
    vertexShader: 'uniform float ground; uniform float height; varying float vLift; void main(){ vec4 w = modelMatrix * vec4(position, 1.0); vLift = (w.y - ground) / height; gl_Position = projectionMatrix * viewMatrix * w; }',
    fragmentShader: 'varying float vLift; void main(){ float near = 1.0 - clamp(vLift, 0.0, 1.0); gl_FragColor = vec4(vec3(near * near), 1.0); }',
  });
}

function blurMaterial(): ShaderMaterial {
  return new ShaderMaterial({
    depthTest: false,
    depthWrite: false,
    uniforms: { source: { value: null }, stride: { value: new Vector2() } },
    vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
    fragmentShader: `
      uniform sampler2D source; uniform vec2 stride; varying vec2 vUv;
      void main(){
        float sum = 0.0; float total = 0.0;
        for (int i = -8; i <= 8; i++) {
          float weight = exp(-float(i * i) / 24.0);
          sum += texture2D(source, vUv + stride * float(i)).r * weight;
          total += weight;
        }
        gl_FragColor = vec4(vec3(sum / total), 1.0);
      }`,
  });
}

/** Alpha blending also fades reflections. On glass only the tint may be see-through, so the shine keeps its full strength. */
function glaze(material: MeshStandardMaterial, room: Texture | null): void {
  material.depthWrite = false;
  // Clear glass returns only a few percent of the room, so it gets a brighter one than the paint does.
  material.envMap = room;
  material.envMapIntensity = 2.4;
  // Panes often lie flush with their frame.
  material.polygonOffset = true;
  material.polygonOffsetFactor = material.polygonOffsetUnits = -1;
  material.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <opaque_fragment>',
      `vec3 shine = max(outgoingLight - totalDiffuse, 0.0);
      float cover = mix(clamp(max(shine.r, max(shine.g, shine.b)), 0.0, 1.0), 1.0, diffuseColor.a);
      outgoingLight = (totalDiffuse * diffuseColor.a + shine) / max(cover, 1e-4);
      diffuseColor.a = cover;
      #include <opaque_fragment>`,
    );
  };
}

/** Untextured see-through surfaces. Decals and foliage carry their shape in a texture and stay as they are. */
const isGlass = (material: Material): material is MeshStandardMaterial =>
  material instanceof MeshStandardMaterial && material.transparent && material.opacity < 1 && !material.map && !material.alphaMap;

/** Evenly spread directions. The farthest vertex along each one outlines the model from every side. */
const DIRECTIONS = Array.from({ length: 96 }, (_, i) => {
  const y = 1 - (2 * i + 1) / 96;
  const turn = i * Math.PI * (3 - Math.sqrt(5));
  return new Vector3(Math.cos(turn) * Math.sqrt(1 - y * y), y, Math.sin(turn) * Math.sqrt(1 - y * y));
});

function outline(meshes: Mesh[], box: Box3): Vector3[] {
  const best = DIRECTIONS.map(() => ({ reach: -Infinity, point: new Vector3() }));
  const v = new Vector3();
  const test = () => DIRECTIONS.forEach((direction, i) => {
    const reach = v.dot(direction);
    if (reach > best[i]!.reach) {
      best[i]!.reach = reach;
      best[i]!.point.copy(v);
    }
  });
  for (const mesh of meshes) {
    if ((mesh as InstancedMesh).isInstancedMesh) {
      for (let i = 0; i < 8; i++) {
        v.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z);
        test();
      }
      continue;
    }
    for (let i = 0; i < (mesh.geometry.attributes.position?.count ?? 0); i++) {
      mesh.getVertexPosition(i, v).applyMatrix4(mesh.matrixWorld);
      test();
    }
  }
  return best.filter(({ reach }) => reach > -Infinity).map(({ point }) => point);
}

/** Product light for the real materials. The study modes use less, so clay and checkers keep their contrast. */
const RIGS = {
  studio: { environment: 0.6, key: 1.35, rim: 2.4, fill: 0.2 },
  study: { environment: 0.36, key: 1.35, rim: 0.8, fill: 0.2 },
};

function niceStep(value: number): number {
  const base = 10 ** Math.floor(Math.log10(value));
  const ratio = value / base;
  return base * (ratio >= 5 ? 5 : ratio >= 2 ? 2 : 1);
}

const HOME = new Vector3(0.62, 0.42, 1).normalize();
const KEY = new Vector3(0.9, 1.7, 1.25).normalize();
const SHADOW_MAP = 2048;
const SHADOW_BLUR = 12;
/** A click this many pixels beside a rotor blade or an aerial still lands on it. */
const REACH = 9;

export class ModelScene {
  onframe: () => void = () => {};
  onidle: () => void = () => {};

  private renderer: WebGLRenderer;
  private scene = new Scene();
  private camera = new PerspectiveCamera(32, 1, 0.01, 100);
  private controls: OrbitControls;
  private models = new Map<string, Promise<Model>>();
  private main: Model | null = null;
  private left: Model | null = null;
  private stageGroup = new Group();
  private key = new DirectionalLight('#fff6ea');
  private rim = new DirectionalLight('#8fd0ff');
  private fill = new DirectionalLight('#ffd9b0');
  private grid = new Mesh(new PlaneGeometry(1, 1), gridMaterial());
  private floor = new Mesh(new PlaneGeometry(1, 1), floorMaterial());
  private clay = new MeshStandardMaterial({ color: '#949da7', roughness: 0.82, side: DoubleSide });
  private normals = new MeshNormalMaterial({ side: DoubleSide });
  private uv = new MeshStandardMaterial({ map: checkerTexture(), roughness: 0.75, side: DoubleSide });
  private noUv = new MeshStandardMaterial({ color: '#8f2740', roughness: 0.9, side: DoubleSide });
  private reticle = new Mesh(new RingGeometry(0.78, 1, 48), new MeshBasicMaterial({ color: '#80deff', side: DoubleSide, transparent: true, depthTest: false, depthWrite: false, toneMapped: false }));
  private pointer: [number, number] | null = null;
  private dark = new MeshStandardMaterial({ color: '#0f1b27', roughness: 1, side: DoubleSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
  private ray = new Raycaster();
  private surface: Surface = 'material';
  private wire = false;
  private wipe = 0.5;
  private compareMode: CompareMode = 'wipe';
  private draws = 0;
  /** Aspect ratio the camera distance was last fitted for. */
  private framed = 1;
  private fitted = false;
  /** True until the reviewer moves the camera. Until then a resize frames the model again. */
  private home = true;
  private center = new Vector3();
  private radius = 1;
  private footprint = new WebGLRenderTarget(512, 512, { type: HalfFloatType });
  private frame = 0;
  private request = 0;
  private idle: ReturnType<typeof setTimeout> | undefined;
  private resize: ResizeObserver;
  private disposed = false;

  constructor(private host: HTMLElement) {
    this.renderer = new WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.renderer.toneMapping = ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = VSMShadowMap;
    this.canvas.className = 'model-canvas';
    host.prepend(this.canvas);

    // The reflections come from a small room built in code, so nothing is downloaded.
    const pmrem = new PMREMGenerator(this.renderer);
    const room = new RoomEnvironment();
    this.scene.environment = pmrem.fromScene(room, 0.02).texture;
    room.dispose();
    pmrem.dispose();

    this.key.castShadow = true;
    this.key.shadow.mapSize.set(SHADOW_MAP, SHADOW_MAP);
    this.key.shadow.radius = SHADOW_BLUR;
    this.key.shadow.blurSamples = 20;
    this.key.shadow.bias = -0.0004;
    for (const plane of [this.grid, this.floor]) plane.rotation.x = -Math.PI / 2;
    // Glass blends over the floor, so the floor always goes first.
    this.grid.renderOrder = -2;
    this.floor.renderOrder = -1;
    (this.grid.material as ShaderMaterial).uniforms.contact!.value = this.footprint.texture;
    this.floor.receiveShadow = true;
    this.stageGroup.add(this.key, this.key.target, this.rim, this.rim.target, this.fill, this.fill.target, this.grid, this.floor, new HemisphereLight('#cfe6ff', '#1b1410', 0.12));
    this.stageGroup.visible = false;
    this.reticle.visible = false;
    this.reticle.renderOrder = 10;
    this.scene.add(this.stageGroup, this.reticle);

    this.controls = new OrbitControls(this.camera, this.canvas);
    this.controls.enableDamping = !matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.controls.dampingFactor = 0.09;
    this.controls.maxPolarAngle = Math.PI * 0.94;
    // Vertical swipes keep scrolling the page on phones; horizontal ones orbit.
    this.canvas.style.touchAction = 'pan-y';
    // On a long vehicle the nose and the tail are far from the centre, so zoom goes where the pointer is.
    this.controls.zoomToCursor = true;
    this.controls.addEventListener('change', () => this.invalidate());
    this.controls.addEventListener('start', () => (this.home = false));
    const aim = (at: [number, number] | null) => {
      this.pointer = at;
      if (at || this.reticle.visible) this.invalidate();
    };
    this.canvas.addEventListener('pointermove', (event) => aim(this.aiming && event.pointerType !== 'touch' && !event.buttons ? [event.clientX, event.clientY] : null));
    this.canvas.addEventListener('pointerleave', () => aim(null));

    this.resize = new ResizeObserver(() => this.layout());
    this.resize.observe(host);
    this.layout();
  }

  get canvas(): HTMLCanvasElement {
    return this.renderer.domElement;
  }

  /** Shows one model, or two sharing a camera with `leftUrl` left of the wipe. Resolves false when superseded. */
  async show(url: string, leftUrl: string | null): Promise<ModelInfo | false> {
    const request = ++this.request;
    const [main, left] = await Promise.all([this.load(url), leftUrl ? this.load(leftUrl) : null]);
    if (request !== this.request || this.disposed) return false;
    for (const model of [this.main, this.left]) model?.root.removeFromParent();
    this.main = main;
    this.left = left;
    this.scene.add(main.root);
    if (left) this.scene.add(left.root);
    this.placeStage();
    this.applySurface();
    if (!this.fitted) this.reset();
    this.reframe();
    this.fitted = true;
    this.invalidate();
    const size = main.box.getSize(new Vector3());
    return { size: [size.x, size.y, size.z], triangles: main.triangles, withoutUv: main.parts.filter((p) => !p.hasUv).length };
  }

  setSurface(surface: Surface): void {
    this.surface = surface;
    this.applySurface();
  }

  setWire(on: boolean): void {
    this.wire = on;
    this.applySurface();
  }

  setWipe(at: number): void {
    this.wipe = at;
    this.invalidate();
  }

  setCompareMode(mode: CompareMode): void {
    if (mode === this.compareMode) return;
    this.compareMode = mode;
    this.reframe();
    this.invalidate();
  }

  /** Draw calls of the last frame, over both halves of a comparison. Shadow map passes are not included. */
  get drawCalls(): number {
    return this.draws;
  }

  reset(): void {
    if (!this.main) return;
    this.framed = this.viewAspect;
    const distance = this.fitDistance(HOME, this.framed);
    this.controls.target.copy(this.center);
    this.controls.minDistance = this.radius * 0.12;
    this.controls.maxDistance = distance * 4;
    this.camera.position.copy(this.center).addScaledVector(HOME, distance);
    this.controls.update();
    this.home = true;
    this.invalidate();
  }

  get azimuth(): number {
    return Math.round((this.controls.getAzimuthalAngle() * 180) / Math.PI);
  }

  set azimuth(degrees: number) {
    const offset = new Spherical().setFromVector3(this.camera.position.clone().sub(this.controls.target));
    offset.theta = (degrees * Math.PI) / 180;
    this.camera.position.setFromSpherical(offset).add(this.controls.target);
    this.home = false;
    this.controls.update();
    this.invalidate();
  }

  /** World-space hit under a pointer, on whichever model is visible there. */
  pick(clientX: number, clientY: number): Hit | null {
    const side = this.sideAt(clientX);
    let hit = this.cast(clientX, clientY, side);
    for (let i = 0; i < 8 && !hit; i++) hit = this.cast(clientX + Math.cos((i * Math.PI) / 4) * REACH, clientY + Math.sin((i * Math.PI) / 4) * REACH, side);
    return hit && { point: hit.point.toArray().map((n) => Math.round(n * 1e5) / 1e5) as Point, side };
  }

  /** Pixels inside the stage. In a split, `side` picks the half the point is drawn in. */
  project(point: Point, side: Side = 'main'): { x: number; y: number } | null {
    const { x, width } = this.viewport(side);
    const v = this.through(side, () => new Vector3(...point).project(this.camera));
    if (v.z > 1 || Math.abs(v.x) > 1 || Math.abs(v.y) > 1) return null;
    return { x: x + ((v.x + 1) / 2) * width, y: ((1 - v.y) / 2) * this.host.clientHeight };
  }

  /** True when the surface of that side's model hides the point from the camera. */
  occluded(point: Point, side: Side): boolean {
    const model = this[side];
    if (!model) return false;
    const direction = new Vector3(...point).sub(this.camera.position);
    const distance = direction.length();
    this.ray.set(this.camera.position, direction.normalize());
    // The slack follows the size of the model, not the distance, so a part just behind a panel still counts as hidden.
    this.ray.far = Math.max(distance - this.radius * 0.035, 0);
    const solid = model.parts.filter((p) => !(p.glass && this.realistic));
    return this.ray.intersectObjects(solid.map((p) => p.mesh), false).length > 0;
  }

  /** Turns the camera so that a point faces the viewer, and brings it back into the frame after a close-up elsewhere. */
  face(point: Point, side: Side): void {
    const target = this.controls.target;
    if (!this.project(point, side)) {
      const shift = new Vector3(...point).sub(target);
      target.add(shift);
      this.camera.position.add(shift);
      this.controls.update();
      this.camera.updateMatrixWorld();
      this.home = false;
    }
    const outward = new Vector3(...point).sub(this.center);
    if (Math.hypot(outward.x, outward.z) > 1e-4 && this.occluded(point, side)) this.azimuth = (Math.atan2(outward.x, outward.z) * 180) / Math.PI;
    this.invalidate();
  }

  /** Screen direction of the world axes, for the corner gizmo. */
  axes(): Array<{ x: number; y: number }> {
    const inverse = this.camera.quaternion.clone().invert();
    return [new Vector3(1, 0, 0), new Vector3(0, 1, 0), new Vector3(0, 0, 1)].map((axis) => {
      axis.applyQuaternion(inverse);
      return { x: axis.x, y: -axis.y };
    });
  }

  invalidate(): void {
    if (!this.frame && !this.disposed) this.frame = requestAnimationFrame(() => this.render());
  }

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.frame);
    clearTimeout(this.idle);
    this.resize.disconnect();
    this.controls.dispose();
    for (const pending of this.models.values()) void pending.then(disposeModel, () => {});
    for (const material of [this.clay, this.normals, this.uv, this.noUv, this.dark]) material.dispose();
    this.uv.map?.dispose();
    this.scene.environment?.dispose();
    this.footprint.dispose();
    for (const mesh of [this.grid, this.floor, this.reticle]) {
      mesh.geometry.dispose();
      (mesh.material as Material).dispose();
    }
    this.key.shadow.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
    this.canvas.remove();
  }

  private load(url: string): Promise<Model> {
    let model = this.models.get(url);
    if (!model) {
      model = new GLTFLoader().loadAsync(url).then((gltf) => this.prepare(gltf.scene));
      // A failed download may succeed on the next attempt.
      model.catch(() => this.models.delete(url));
      this.models.set(url, model);
    }
    return model;
  }

  private prepare(root: Object3D): Model {
    const meshes: Mesh[] = [];
    root.traverse((node) => {
      if ((node as Mesh).isMesh) meshes.push(node as Mesh);
    });
    let triangles = 0;
    const line = new MeshBasicMaterial({ color: '#80deff', wireframe: true, transparent: true, toneMapped: false });
    const parts = meshes.map((mesh): Part => {
      for (const material of [mesh.material].flat()) {
        for (const value of Object.values(material)) if (value instanceof Texture) value.anisotropy = 8;
        if (isGlass(material)) glaze(material, this.scene.environment);
      }
      const { index, attributes } = mesh.geometry;
      triangles += (index ? index.count : (attributes.position?.count ?? 0)) / 3;
      if (!attributes.normal) mesh.geometry.computeVertexNormals();
      mesh.castShadow = mesh.receiveShadow = true;
      const wire = mesh.clone(false);
      wire.position.set(0, 0, 0);
      wire.quaternion.identity();
      wire.scale.set(1, 1, 1);
      wire.material = line;
      wire.castShadow = wire.receiveShadow = false;
      wire.visible = false;
      mesh.add(wire);
      return { mesh, original: mesh.material, wire, hasUv: Boolean(attributes.uv), glass: [mesh.material].flat().every(isGlass) };
    });
    root.updateMatrixWorld(true);
    // Dense meshes would fill up with solid colour, so their lines are fainter.
    line.opacity = Math.min(0.62, Math.max(0.16, 0.62 * Math.sqrt(12000 / Math.max(triangles, 1))));
    const box = new Box3().setFromObject(root, true);
    if (box.isEmpty()) box.set(new Vector3(), new Vector3());
    return { root, parts, box, hull: outline(meshes, box), line, triangles: Math.round(triangles) };
  }

  /** The model shows its own materials. */
  private get realistic(): boolean {
    return this.surface === 'material' && !this.wire;
  }

  /** The viewer marks the stage while a click places a pin or a measurement. */
  private get aiming(): boolean {
    return this.host.classList.contains('is-aiming');
  }

  private get hull(): Vector3[] {
    return [this.main, this.left].flatMap((model) => model?.hull ?? []);
  }

  private get splitting(): boolean {
    return this.compareMode === 'split' && this.left !== null && this.main !== null;
  }

  /** The horizontal pixels a side is drawn in: half the canvas in a split, otherwise all of it. */
  private viewport(side: Side): { x: number; width: number } {
    const width = this.host.clientWidth;
    if (!this.splitting) return { x: 0, width };
    const leftWidth = Math.floor(width / 2);
    return side === 'left' ? { x: 0, width: leftWidth } : { x: leftWidth, width: width - leftWidth };
  }

  /** Aspect ratio of the narrowest view on screen, which is the one the models have to fit in. */
  private get viewAspect(): number {
    return this.splitting ? Math.max(this.viewport('left').width, 1) / Math.max(this.host.clientHeight, 1) : this.camera.aspect;
  }

  /** Runs `work` with the camera shaped like one side's view, then restores the full canvas shape. */
  private through<T>(side: Side, work: () => T): T {
    if (!this.splitting) return work();
    const { aspect } = this.camera;
    this.camera.aspect = Math.max(this.viewport(side).width, 1) / Math.max(this.host.clientHeight, 1);
    this.camera.updateProjectionMatrix();
    try {
      return work();
    } finally {
      this.camera.aspect = aspect;
      this.camera.updateProjectionMatrix();
    }
  }

  /** Distance at which the models fill the view from a direction. */
  private fitDistance(direction: Vector3, aspect: number): number {
    // Fit the silhouette itself. The corners of a rotor disc's box are empty and would push the camera back.
    const right = new Vector3(direction.z, 0, -direction.x);
    if (right.lengthSq() < 1e-8) right.set(1, 0, 0);
    right.normalize();
    const up = new Vector3().crossVectors(direction, right);
    const tan = Math.tan((this.camera.fov * Math.PI) / 360);
    const offset = new Vector3();
    let distance = this.radius * 0.5;
    for (const point of this.hull) {
      offset.copy(point).sub(this.center);
      distance = Math.max(distance, offset.dot(direction) + Math.max(Math.abs(offset.dot(up)) / tan, Math.abs(offset.dot(right)) / (tan * aspect)) * 1.08);
    }
    return distance;
  }

  /** Entering or leaving a split changes the shape of the view. Keeps the reviewer's angle and moves the camera so the same part stays in frame. */
  private reframe(): void {
    // OrbitControls aims its zoom through the full canvas, which is off by half a view in a split.
    this.controls.zoomToCursor = !this.splitting;
    const aspect = this.viewAspect;
    if (!this.main || Math.abs(aspect - this.framed) < 1e-6) return;
    if (this.home) return this.reset();
    const offset = this.camera.position.clone().sub(this.controls.target);
    const direction = offset.clone().normalize();
    const ratio = this.fitDistance(direction, aspect) / this.fitDistance(direction, this.framed);
    this.framed = aspect;
    this.controls.maxDistance = this.fitDistance(HOME, aspect) * 4;
    this.camera.position.copy(this.controls.target).addScaledVector(offset, ratio);
    this.controls.update();
    this.invalidate();
  }

  private sideAt(clientX: number): Side {
    const box = this.canvas.getBoundingClientRect();
    if (this.splitting) return clientX - box.left < this.viewport('left').width ? 'left' : 'main';
    return this.left && (clientX - box.left) / box.width < this.wipe ? 'left' : 'main';
  }

  private cast(clientX: number, clientY: number, side: Side): Intersection | null {
    const box = this.canvas.getBoundingClientRect();
    const { x, width } = this.viewport(side);
    const at = new Vector2(((clientX - box.left - x) / width) * 2 - 1, 1 - ((clientY - box.top) / box.height) * 2);
    this.through(side, () => this.ray.setFromCamera(at, this.camera));
    this.ray.far = Infinity;
    return this.ray.intersectObjects(this[side]?.parts.map((p) => p.mesh) ?? [], false)[0] ?? null;
  }

  /** Lays a ring on the surface under the pointer, the same size on screen for a radio and an aircraft. */
  private aim(): void {
    const hit = this.pointer && this.aiming ? this.cast(...this.pointer, this.sideAt(this.pointer[0])) : null;
    this.reticle.visible = Boolean(hit?.face);
    if (!hit?.face) return;
    const depth = -hit.point.clone().applyMatrix4(this.camera.matrixWorldInverse).z;
    const normal = hit.face.normal.clone().applyNormalMatrix(new Matrix3().getNormalMatrix(hit.object.matrixWorld));
    this.reticle.position.copy(hit.point);
    this.reticle.lookAt(hit.point.clone().add(normal));
    this.reticle.scale.setScalar(((2 * Math.tan((this.camera.fov * Math.PI) / 360) * depth) / this.host.clientHeight) * 15);
  }

  private applySurface(): void {
    const rig = this.realistic ? RIGS.studio : RIGS.study;
    this.scene.environmentIntensity = rig.environment;
    this.key.intensity = rig.key;
    this.rim.intensity = rig.rim;
    this.fill.intensity = rig.fill;
    for (const model of [this.main, this.left]) {
      for (const part of model?.parts ?? []) {
        part.wire.visible = this.wire;
        // Real glass lets the light into the cabin. In the study modes it is a solid shape like any other.
        part.mesh.castShadow = !(part.glass && this.realistic);
        part.mesh.material =
          this.surface === 'clay' ? this.clay
          : this.surface === 'normals' ? this.normals
          : this.surface === 'uv' ? (part.hasUv ? this.uv : this.noUv)
          : this.wire ? this.dark
          : part.original;
      }
    }
    this.renderer.shadowMap.needsUpdate = true;
    this.invalidate();
  }

  /** Fits lights, shadow, grid and floor to the models on screen. Everything scales with their size. */
  private placeStage(): void {
    const box = this.main!.box.clone();
    if (this.left) box.union(this.left.box);
    const center = box.getCenter(this.center);
    const radius = (this.radius = Math.max(box.getSize(new Vector3()).length() / 2, 1e-4));
    const ground = box.min.y;
    this.key.position.copy(center).addScaledVector(KEY, radius * 4);
    this.rim.position.copy(center).add(new Vector3(-1.4, 0.9, -1.3).multiplyScalar(radius * 2.2));
    this.fill.position.copy(center).add(new Vector3(-1.5, 0.35, 1.1).multiplyScalar(radius * 2.2));
    for (const light of [this.key, this.rim, this.fill]) light.target.position.copy(center);

    // Every shadow texel goes to the silhouette as the key light sees it, down to where it lands on the floor.
    const right = new Vector3(KEY.z, 0, -KEY.x).normalize();
    const up = new Vector3().crossVectors(KEY, right);
    const offset = new Vector3();
    let half = radius * 0.05;
    let nearest = -Infinity;
    let farthest = Infinity;
    for (const point of this.hull) {
      offset.copy(point).sub(center);
      half = Math.max(half, Math.abs(offset.dot(right)), Math.abs(offset.dot(up)));
      nearest = Math.max(nearest, offset.dot(KEY));
      farthest = Math.min(farthest, offset.dot(KEY) - (point.y - ground) / KEY.y);
    }
    half *= 1 + (SHADOW_BLUR * 4) / SHADOW_MAP;
    const shadow = this.key.shadow.camera;
    shadow.left = shadow.bottom = -half;
    shadow.right = shadow.top = half;
    shadow.near = radius * 3.9 - nearest;
    shadow.far = radius * 4.1 - farthest;
    shadow.updateProjectionMatrix();
    this.key.shadow.normalBias = ((half * 2) / SHADOW_MAP) * 2;

    const reach = radius * 5;
    for (const plane of [this.grid, this.floor]) {
      plane.position.set(center.x, ground, center.z);
      plane.scale.setScalar(reach * 2);
    }
    this.grid.position.y -= radius * 0.002;
    const uniforms = (this.grid.material as ShaderMaterial).uniforms;
    uniforms.cell!.value = niceStep(radius / 2.5);
    uniforms.reach!.value = reach;
    this.bakeFootprint(box, uniforms.foot!.value as Vector2);
    this.stageGroup.visible = true;
  }

  /** Looks up through the floor and blurs whatever comes close to it, so wheels and skids sit on the ground at any scale. */
  private bakeFootprint(box: Box3, foot: Vector2): void {
    const size = box.getSize(new Vector3());
    const margin = this.radius * 0.25;
    foot.set(size.x / 2 + margin, size.z / 2 + margin);
    const camera = new OrthographicCamera(-foot.x, foot.x, foot.y, -foot.y, 0, size.y + margin * 2);
    camera.position.set(this.center.x, box.min.y - margin, this.center.z);
    camera.up.set(0, 0, 1);
    camera.lookAt(this.center);
    const material = footprintMaterial();
    material.uniforms.ground!.value = box.min.y;
    material.uniforms.height!.value = Math.max(size.y * 0.3, 1e-5);

    const { main, left, renderer, scene } = this;
    for (const part of main!.parts) part.wire.visible = false;
    if (left) left.root.visible = false;
    main!.root.visible = true;
    this.stageGroup.visible = this.reticle.visible = false;
    scene.overrideMaterial = material;
    renderer.setRenderTarget(this.footprint);
    renderer.render(scene, camera);
    scene.overrideMaterial = null;

    const blur = blurMaterial();
    const quad = new FullScreenQuad(blur);
    const spare = this.footprint.clone();
    let [from, to] = [this.footprint, spare];
    for (const width of [0.05, 0.02]) {
      for (const axis of [new Vector2(1 / foot.x, 0), new Vector2(0, 1 / foot.y)]) {
        blur.uniforms.source!.value = from.texture;
        (blur.uniforms.stride!.value as Vector2).copy(axis).multiplyScalar((this.radius * width) / 16);
        renderer.setRenderTarget(to);
        quad.render(renderer);
        [from, to] = [to, from];
      }
    }
    renderer.setRenderTarget(null);
    for (const used of [material, blur, quad, spare]) used.dispose();
  }

  private layout(): void {
    const width = this.host.clientWidth;
    const height = this.host.clientHeight;
    if (!width || !height) return;
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height, false);
    if (this.home && this.main) this.reset();
    else this.framed = this.viewAspect;
    // Resizing clears the canvas, so draw again right away instead of flashing.
    this.render();
  }

  private render(): void {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    if (this.disposed) return;
    if (this.controls.update()) this.invalidate();
    // The clip planes hug the model, which keeps depth exact on panels that nearly touch.
    const away = this.camera.position.distanceTo(this.center);
    this.camera.near = Math.max((away - this.radius) * 0.25, this.radius * 0.002);
    this.camera.far = away + this.radius * 8;
    this.camera.updateProjectionMatrix();
    this.camera.updateMatrixWorld();
    this.aim();
    const width = this.host.clientWidth;
    const height = this.host.clientHeight;
    // Models and lights stand still, so one shadow pass per model is enough. A comparison needs one per side.
    this.renderer.shadowMap.autoUpdate = this.left !== null;
    this.draws = 0;
    const draw = () => {
      this.renderer.render(this.scene, this.camera);
      // three.js restarts its count on every render call, so a comparison adds up both sides.
      this.draws += this.renderer.info.render.calls;
    };
    if (this.left && this.main && this.compareMode === 'split') {
      this.renderer.setScissorTest(true);
      for (const side of ['left', 'main'] as const) {
        const { x, width: w } = this.viewport(side);
        this.left.root.visible = side === 'left';
        this.main.root.visible = side === 'main';
        this.renderer.setViewport(x, 0, w, height);
        this.renderer.setScissor(x, 0, w, height);
        if (w > 0) this.through(side, draw);
      }
      this.renderer.setViewport(0, 0, width, height);
      this.renderer.setScissorTest(false);
      this.left.root.visible = this.main.root.visible = true;
    } else if (this.left && this.main) {
      const split = Math.round(width * this.wipe);
      this.renderer.setScissorTest(true);
      for (const [model, x, w] of [[this.left, 0, split], [this.main, split, width - split]] as const) {
        this.left.root.visible = model === this.left;
        this.main.root.visible = model === this.main;
        this.renderer.setScissor(x, 0, w, height);
        if (w > 0) draw();
      }
      this.renderer.setScissorTest(false);
      this.left.root.visible = this.main.root.visible = true;
    } else {
      if (this.main) this.main.root.visible = true;
      draw();
    }
    this.onframe();
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.onidle(), 90);
  }
}

function disposeModel(model: Model): void {
  model.line.dispose();
  for (const { mesh, original } of model.parts) {
    mesh.geometry.dispose();
    for (const material of Array.isArray(original) ? original : [original]) {
      for (const value of Object.values(material)) if (value instanceof Texture) value.dispose();
      material.dispose();
    }
  }
}
