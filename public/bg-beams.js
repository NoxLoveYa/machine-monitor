// The background shader: a few narrow diagonal crimson light beams with a pale-hot core and a quick falloff, on a near-black field
// (a vignette keeps the lower left dark, the beams come in from the top right, behind the window's top edge) and a faint blue
// fringe. Darkness is what makes the light. Everything is a smooth function of position and time (gaussians, sines): no
// per-frame randomness, so it drifts without grain. The only noise is a STATIC ±1.5/255 dither that keeps the dark gradients
// from banding.
// Uniforms: `mood` (0..1) brightens and warms the beams when something failed or is offline; `energy` (0..1) is how many jobs
// run (the page turns it into the drift speed through the clock `t`, see startShader's `speed`); `ax`, `ay`: the top centre of the
// window in `p` space (the page measures it and the shader module eases to it): the beams and the vignette are drawn relative to
// it, so on any screen they come in at the window's lit top edge ((0, .33) is where they were drawn before it was a uniform).
// `g` (coverage) and `core` are both at most 1, which is what the contrast test in ui-static.test.mjs relies on.

import { GLSL_HEAD } from './shader.js';

// The picture repeats exactly every 20π in `tt`, i.e. 400π seconds of `t`: the clock wraps here without a visible jump.
// tt = t*.05; every tt frequency must be a multiple of .1
export const BEAMS_PERIOD_S = 400 * Math.PI;

export const BEAMS_FRAG = `${GLSL_HEAD}
uniform float mood; uniform float energy; uniform float ax; uniform float ay;
void main(){
  vec2 fc=gl_FragCoord.xy; vec2 p=(fc-.5*r)/r.y;
  vec2 anchor=vec2(ax,ay);
  float across=(p.x+p.y)*.7071, along=(p.x-p.y)*.7071;
  float tt=t*.05;
  float acc=0., halo=0.;
  for(int i=0;i<5;i++){
    float fi=float(i);
    float c=.12+fi*.09+.035*sin(tt*2.3+fi*1.9)+.03*sin(tt*.9+1.)+(m.x-.5)*.05+dot(anchor-vec2(0.,.33),vec2(.7071));
    float s=.016+.005*sin(fi*2.1+tt*1.3);
    float d=across-c;
    float a0=.12*sin(fi*1.3+tt*1.7)+.08*(fi-2.)-.05;
    float env=exp(-pow((along-a0)/(.42+.08*sin(fi*1.7+tt)),2.));
    float k=env*(.6+.4*sin(fi*1.7+1.+tt*1.1));
    acc+=k*(exp(-d*d/(2.*s*s))+.05*exp(-d*d/(24.*s*s)));
    halo+=k*exp(-d*d/(2.*.16*.16));
  }
  acc*=1.3+.15*mood;
  float g=1.-exp(-acc*2.4);
  float core=smoothstep(.5,1.2,acc);
  vec3 col=vec3(.016,.016,.022);
  vec3 crimson=mix(vec3(.9,.1,.22),vec3(.95,.3,.12),mood*.5), hot=vec3(1.,.5,.58), blue=vec3(.22,.24,.95);
  col+=mix(crimson,hot,core*core)*g*(.35+.5*core);
  col+=blue*g*(1.-core)*(1.-core)*.16*(1.-.4*mood);
  col+=blue*halo*(1.-g)*(1.-g)*.02;
  vec2 mp=(m*r-.5*r)/r.y; float ml=exp(-dot(p-mp,p-mp)*5.);
  col+=vec3(1.,.5,.55)*ml*.045;
  col*=mix(.12,1.,smoothstep(1.,.15,length(p-anchor-vec2(.22,.1))));
  col+=(hash(fc)-.5)*(3./255.);
  gl_FragColor=vec4(col,1.);
}`;
