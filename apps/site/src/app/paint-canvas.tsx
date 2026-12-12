"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The painting, moving. The host element already shows the painting as a CSS background; this draws the same
// picture on a canvas over it and lets the washes drift slowly, like wet paint. With no WebGL, with reduced
// motion, or before the picture loads, the still background is what shows. Draws only while on screen.

import { useEffect, useRef } from "react";

const VERTEX = "attribute vec2 p;varying vec2 v;void main(){v=p*.5+.5;gl_Position=vec4(p,0.,1.);}";

const FRAGMENT = `
precision mediump float;
uniform sampler2D tex;
uniform float time;
uniform vec2 box;
uniform vec2 picture;
varying vec2 v;
float hash(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453);}
float noise(vec2 p){
  vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);
  return mix(mix(hash(i),hash(i+vec2(1.,0.)),f.x),mix(hash(i+vec2(0.,1.)),hash(i+vec2(1.,1.)),f.x),f.y);
}
float fbm(vec2 p){float a=.5,s=0.;for(int i=0;i<4;i++){s+=a*noise(p);p=p*2.03+7.1;a*=.5;}return s;}
void main(){
  float boxRatio=box.x/box.y,pictureRatio=picture.x/picture.y;
  vec2 fit=boxRatio>pictureRatio?vec2(1.,pictureRatio/boxRatio):vec2(boxRatio/pictureRatio,1.);
  vec2 uv=(vec2(v.x,1.-v.y)-.5)*fit*.9+.5;
  float t=time*.035;
  vec2 warp=vec2(fbm(uv*vec2(1.6,3.2)+vec2(t,-t*.4)),fbm(uv*vec2(1.6,3.2)+vec2(4.7-t*.7,1.9+t*.3)))-.5;
  vec2 flow=warp*vec2(.085,.035)+vec2(sin(t*.9+uv.y*5.)*.012,0.);
  vec3 colour=texture2D(tex,uv+flow).rgb;
  colour*=1.+(fbm(uv*2.+vec2(-t*.6,t*.2))-.5)*.05;
  gl_FragColor=vec4(colour,1.);
}`;

function program(gl: WebGLRenderingContext): WebGLProgram | null {
  const made = gl.createProgram();
  for (const [kind, text] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]] as const) {
    const shader = gl.createShader(kind);
    if (!shader) return null;
    gl.shaderSource(shader, text);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) return null;
    gl.attachShader(made, shader);
  }
  gl.linkProgram(made);
  return gl.getProgramParameter(made, gl.LINK_STATUS) ? made : null;
}

export function PaintCanvas() {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    const host = canvas?.parentElement;
    if (!canvas || !host || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const gl = canvas.getContext("webgl", { alpha: false, antialias: false, powerPreference: "low-power" });
    const made = gl ? program(gl) : null;
    if (!gl || !made) return;

    gl.useProgram(made);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const corner = gl.getAttribLocation(made, "p");
    gl.enableVertexAttribArray(corner);
    gl.vertexAttribPointer(corner, 2, gl.FLOAT, false, 0, 0);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    for (const [name, value] of [[gl.TEXTURE_WRAP_S, gl.MIRRORED_REPEAT], [gl.TEXTURE_WRAP_T, gl.MIRRORED_REPEAT], [gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR]] as const) {
      gl.texParameteri(gl.TEXTURE_2D, name, value);
    }
    const time = gl.getUniformLocation(made, "time");
    const box = gl.getUniformLocation(made, "box");
    const picture = gl.getUniformLocation(made, "picture");

    let shown = "";
    let loaded = false;
    let onScreen = false;
    let frame = 0;
    let last = 0;

    // The picture is whatever the host's CSS background is right now (theme and screen size choose it).
    const load = () => {
      const url = /url\(["']?([^"')]+)["']?\)/.exec(getComputedStyle(host).backgroundImage)?.[1];
      if (!url || url === shown) return;
      shown = url;
      const image = new Image();
      image.onload = () => {
        if (url !== shown) return;
        // A power-of-two copy, so the washes can mirror at the edges on WebGL 1.
        const copy = document.createElement("canvas");
        copy.width = 1024;
        copy.height = 512;
        copy.getContext("2d")?.drawImage(image, 0, 0, copy.width, copy.height);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, copy);
        gl.uniform2f(picture, image.naturalWidth, image.naturalHeight);
        loaded = true;
        canvas.dataset.ready = "true";
      };
      image.src = url;
    };

    const size = () => {
      const { height, width } = host.getBoundingClientRect();
      const scale = Math.min(window.devicePixelRatio, 2) * 0.6;
      canvas.width = Math.max(2, Math.round(width * scale));
      canvas.height = Math.max(2, Math.round(height * scale));
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform2f(box, width, height);
      load();
    };

    const draw = (now: number) => {
      frame = onScreen ? requestAnimationFrame(draw) : 0;
      if (!loaded || now - last < 32) return;
      last = now;
      gl.uniform1f(time, now / 1000);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    };

    const watchSize = new ResizeObserver(size);
    watchSize.observe(host);
    const watchScreen = new IntersectionObserver(([entry]) => {
      onScreen = Boolean(entry?.isIntersecting);
      if (onScreen && !frame) frame = requestAnimationFrame(draw);
    });
    watchScreen.observe(host);
    const watchTheme = new MutationObserver(load);
    watchTheme.observe(document.documentElement, { attributeFilter: ["data-theme"] });
    size();

    return () => {
      cancelAnimationFrame(frame);
      watchSize.disconnect();
      watchScreen.disconnect();
      watchTheme.disconnect();
    };
  }, []);

  return <canvas aria-hidden="true" className="site-paint__canvas" ref={ref} />;
}
