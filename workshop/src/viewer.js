/**
 * Three.js "cozy studio" viewer: warm key light, sky fill, contact shadow and
 * an orbitable turntable. This is the runtime counterpart of the fork's
 * `--look cozy` renderer target.
 */

import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";

const VIEW_DIRECTIONS = {
  front: new THREE.Vector3(0, 0.42, 1),
  three_quarter: new THREE.Vector3(0.92, 0.5, 0.95),
  side: new THREE.Vector3(1.35, 0.42, 0.12),
  back: new THREE.Vector3(0, 0.45, -1.25),
  top: new THREE.Vector3(0.05, 1.5, 0.35),
};

export class Viewer {
  /** @param {HTMLCanvasElement} canvas */
  constructor(canvas) {
    this.canvas = canvas;
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping =
      THREE.NeutralToneMapping ?? THREE.ACESFilmicToneMapping ?? THREE.NoToneMapping;
    this.renderer.toneMappingExposure = 1.05;

    this.scene = new THREE.Scene();
    this.scene.background = makeSkyTexture();

    this.camera = new THREE.PerspectiveCamera(30, 4 / 3, 0.05, 60);
    this.camera.position.set(1.9, 1.5, 2.5);

    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.target.set(0, 0.62, 0);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.minDistance = 1.4;
    this.controls.maxDistance = 8;
    this.controls.maxPolarAngle = Math.PI * 0.52;
    this.controls.enablePan = false;

    this.addLights();
    this.addGround();

    this.model = new THREE.Group();
    this.scene.add(this.model);
    this.markerGroup = new THREE.Group();
    this.markerGroup.visible = false;
    this.scene.add(this.markerGroup);

    this.turntable = false;
    this.clock = new THREE.Clock();
    this.loader = new GLTFLoader();

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(canvas.parentElement ?? canvas);
    this.resize();
    this.animate();
  }

  addLights() {
    const key = new THREE.DirectionalLight(0xfff1dd, 2.6);
    key.position.set(-2.6, 4.2, 3.2);
    key.castShadow = true;
    key.shadow.mapSize.set(1024, 1024);
    key.shadow.camera.near = 0.5;
    key.shadow.camera.far = 14;
    const d = 2.2;
    key.shadow.camera.left = -d;
    key.shadow.camera.right = d;
    key.shadow.camera.top = d;
    key.shadow.camera.bottom = -d;
    key.shadow.bias = -0.0012;
    key.shadow.radius = 3;
    this.scene.add(key);

    const fill = new THREE.DirectionalLight(0xbfe0f2, 0.85);
    fill.position.set(3.4, 2.4, -2.2);
    this.scene.add(fill);

    const hemi = new THREE.HemisphereLight(0xdff0f8, 0xf4e3c8, 1.15);
    this.scene.add(hemi);
  }

  addGround() {
    const ground = new THREE.Mesh(
      new THREE.CircleGeometry(6, 64),
      new THREE.MeshStandardMaterial({ color: 0xf7ecd8, roughness: 1, metalness: 0 }),
    );
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    this.scene.add(ground);

    // Soft contact darkening right under the feet.
    const blob = new THREE.Mesh(
      new THREE.CircleGeometry(0.55, 48),
      new THREE.MeshBasicMaterial({
        color: 0x8a6b4a,
        transparent: true,
        opacity: 0.14,
        depthWrite: false,
      }),
    );
    blob.rotation.x = -Math.PI / 2;
    blob.position.y = 0.001;
    this.scene.add(blob);
  }

  /** @param {ArrayBuffer} glb */
  async load(glb) {
    const parsed = await new Promise((resolve, reject) => {
      this.loader.parse(glb, "", resolve, reject);
    });
    const previous = this.model;
    this.scene.remove(previous);
    disposeTree(previous);

    this.model = parsed.scene;
    this.model.traverse((node) => {
      if (node.isMesh) {
        node.castShadow = true;
        node.receiveShadow = true;
        const materials = Array.isArray(node.material) ? node.material : [node.material];
        for (const material of materials) {
          if (!material) continue;
          material.vertexColors = Boolean(node.geometry.getAttribute("color"));
          material.envMapIntensity = 0.5;
        }
      }
    });
    this.scene.add(this.model);
  }

  /** @param {Record<string, {point: number[]}>} anchors */
  setAnchors(anchors) {
    for (const child of [...this.markerGroup.children]) {
      this.markerGroup.remove(child);
      child.geometry?.dispose();
      child.material?.dispose();
    }
    const geometry = new THREE.SphereGeometry(0.014, 12, 10);
    const material = new THREE.MeshBasicMaterial({ color: 0x2f6bbf });
    for (const anchor of Object.values(anchors ?? {})) {
      const [x, y, z] = anchor.point;
      const marker = new THREE.Mesh(geometry, material);
      // model space is Z-up; three/glTF is Y-up
      marker.position.set(x, z, -y);
      this.markerGroup.add(marker);
    }
  }

  setAnchorsVisible(visible) {
    this.markerGroup.visible = visible;
  }

  setView(name) {
    const dir = VIEW_DIRECTIONS[name] ?? VIEW_DIRECTIONS.three_quarter;
    const target = this.controls.target;
    const distance = name === "top" ? 3.1 : 3.5;
    this.camera.position
      .copy(new THREE.Vector3(dir.x, dir.y, dir.z).normalize().multiplyScalar(distance))
      .add(target);
    this.controls.update();
  }

  setTurntable(enabled) {
    this.turntable = enabled;
  }

  /** Nudge the camera distance until the model fills the frame nicely. */
  frame() {
    const box = new THREE.Box3().setFromObject(this.model);
    if (box.isEmpty()) return;
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    this.controls.target.set(0, Math.max(0.35, center.y), 0);
    const radius = Math.max(size.y, size.x, size.z);
    const distance = radius / (2 * Math.tan((this.camera.fov * Math.PI) / 360)) + radius * 0.55;
    const dir = this.camera.position.clone().sub(this.controls.target).normalize();
    this.camera.position.copy(dir.multiplyScalar(distance).add(this.controls.target));
    this.controls.update();
  }

  resize() {
    const parent = this.canvas.parentElement;
    if (!parent) return;
    const width = parent.clientWidth;
    const height = parent.clientHeight;
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / Math.max(height, 1);
    this.camera.updateProjectionMatrix();
  }

  animate = () => {
    requestAnimationFrame(this.animate);
    const delta = this.clock.getDelta();
    if (this.turntable) this.model.rotation.y += delta * 0.55;
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  };

  /** PNG snapshot of the current frame. */
  snapshot() {
    this.renderer.render(this.scene, this.camera);
    return this.canvas.toDataURL("image/png");
  }
}

function disposeTree(root) {
  root.traverse((node) => {
    if (!node.isMesh) return;
    node.geometry?.dispose();
    const materials = Array.isArray(node.material) ? node.material : [node.material];
    for (const material of materials) material?.dispose();
  });
}

function makeSkyTexture() {
  const canvas = document.createElement("canvas");
  canvas.width = 4;
  canvas.height = 256;
  const ctx = canvas.getContext("2d");
  const gradient = ctx.createLinearGradient(0, 0, 0, 256);
  gradient.addColorStop(0, "#cfe9f4");
  gradient.addColorStop(0.45, "#eaf4f2");
  gradient.addColorStop(0.72, "#fbf1e0");
  gradient.addColorStop(1, "#f8e8d2");
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 4, 256);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.mapping = THREE.EquirectangularReflectionMapping;
  return texture;
}
