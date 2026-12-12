// The background shader: diagonal crimson light beams whose edges dissolve into dither grain (the Raycast hero look).
// Uniforms: `mood` (0..1) brightens and warms the beams when something failed or is offline; `energy` (0..1) is how many jobs
// run and sets the drift speed. The base strength (1.12) is what the prototype showed with a failure on screen.

import { GLSL_HEAD } from './shader.js';

export const BEAMS_FRAG = `${GLSL_HEAD}
uniform float mood; uniform float energy;
void main(){
  vec2 fc=gl_FragCoord.xy; vec2 p=(fc-.5*r)/r.y;
  float across=(p.x+p.y)*.7071, along=(p.x-p.y)*.7071;
  float tt=t*(.05+.05*energy);
  float acc=0., fine=0.;
  for(int i=0;i<5;i++){
    float fi=float(i);
    float c=-.3+fi*.15+.03*sin(tt*2.3+fi*1.9)+(m.x-.5)*.05;
    float w=.042+.02*sin(fi*2.1+tt*1.3);
    float d=abs(across-c);
    float band=smoothstep(w,w*.1,d);
    float a0=.12*sin(fi*1.3+tt*1.7)+.08*(fi-2.);
    float len=exp(-pow((along-a0)/(.3+.08*sin(fi*1.7+tt)),2.));
    acc+=band*len*(.55+.45*sin(fi*1.7+1.));
  }
  for(int i=0;i<4;i++){
    float fi=float(i); float c=.62+fi*.17+.02*sin(tt+fi); float c2=-.75-fi*.19;
    fine+=(smoothstep(.006,0.,abs(across-c))+smoothstep(.006,0.,abs(across-c2)))*exp(-pow(along*1.2+fi*.1,2.));
  }
  acc*=1.12+.1*mood;
  float n=fract(sin(dot(fc+fract(t*7.)*61.,vec2(12.9898,78.233)))*43758.5453);
  float g=clamp(smoothstep(n-.3,n+.3,acc),0.,1.);
  float core=smoothstep(.5,1.1,acc);
  vec3 col=vec3(.027,.028,.036);
  vec3 crimson=mix(vec3(.9,.1,.22),vec3(.95,.3,.12),mood*.5), hot=vec3(1.,.36,.44), blue=vec3(.22,.24,.95);
  col+=mix(crimson,hot,core*core)*g*(.35+.5*core);
  col+=blue*g*(1.-core)*(1.-core)*.45*(1.-.4*mood);
  col+=mix(blue,crimson,.4)*fine*.35;
  vec2 mp=(m*r-.5*r)/r.y; float ml=exp(-dot(p-mp,p-mp)*5.);
  col+=vec3(1.,.5,.55)*ml*.045;
  vec2 sc=floor(fc/1.5); float s=step(.9975,hash(sc*1.13)); col+=s*.45*(.55+.45*sin(t*1.5+hash(sc)*40.));
  col*=mix(.5,1.,smoothstep(1.4,.25,length(p)));
  gl_FragColor=vec4(col,1.);
}`;
