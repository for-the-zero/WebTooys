"use strict";
const $=id=>document.getElementById(id);
const D=384,LAYERS=12,VOC=8302,MAXPOS=1088,HD=32,KVH=2;
function snack(msg){ try{ const s=$('snack'); if(window.M3eSnackbar) M3eSnackbar.open(msg); else { s.textContent=msg; s.setAttribute('open',''); setTimeout(()=>s.removeAttribute('open'),3500);} }catch(e){} }
async function fetchRobust(url,onprog){
  // chunked Range download with per-chunk retry: a single 14MB fetch dies ('Failed to fetch') on any mid-transfer reset
  const CH=4*1024*1024, parts=[];
  let got=0, whole=false;
  for(let off=0;;off=got){
    let buf=null;
    for(let n=0;n<4&&!buf;n++){
      try{
        const r=await fetch(url,{headers:{Range:'bytes='+off+'-'+(off+CH-1)}});
        if(r.status===200){ if(off>0) throw new Error(url+' 服务器拒绝续传'); buf=new Uint8Array(await r.arrayBuffer()); whole=true; break; }
        if(r.status!==206) throw new Error(url+' 加载失败 HTTP '+r.status);
        const b=new Uint8Array(await r.arrayBuffer());
        if(b.length) buf=b;
      }catch(e){ if(n===3) throw e; await new Promise(s=>setTimeout(s,500*(n+1))); }
    }
    parts.push(buf); got+=buf.length;
    onprog&&onprog('正在下载 '+url.slice(2)+'… '+(got/1048576).toFixed(1)+' MB');
    if(whole||buf.length<CH) break;
  }
  const out=new Uint8Array(got); let p=0;
  for(const b of parts){ out.set(b,p); p+=b.length; }
  return out;
}
async function decompressBlob(onprog){
  const comp=await fetchRobust('./weights.bin',onprog);
  onprog&&onprog('正在解压模型权重…');
  const ds=new DecompressionStream('deflate');
  const buf=await new Response(new Blob([comp]).stream().pipeThrough(ds)).arrayBuffer();
  return new Uint8Array(buf);
}
/* ---------- tokenizer (port of tools/tokenizer.py) ---------- */
class Tok{
  constructor(header){
    this.tokens=header.vocab; this.specials=header.specials||{};
    this.stoi=new Map(); this.tokens.forEach((t,i)=>{ if(!this.stoi.has(t)) this.stoi.set(t,i); });
    this.spSet=new Set(Object.keys(this.specials));
    this.maxLen=0; for(const t of this.tokens){ if(!this.spSet.has(t)){ const l=[...t].length; if(l>this.maxLen)this.maxLen=l; } }
    const esc=s=>s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
    const pats=Object.keys(this.specials).sort((a,b)=>b.length-a.length).map(esc);
    this.spRe=new RegExp(pats.join('|'),'g');
    this.wsMap={' ':this.stoi.get('<space>'),'\n':this.stoi.get('<newline>'),'\t':this.stoi.get('<space>')};
    this.unk=this.stoi.get('<unk>'); this.bos=this.stoi.get('<bos>'); this.eos=this.stoi.get('<eos>');
    this.sep=this.stoi.get('<sep>'); this.user=this.stoi.get('<user>'); this.asst=this.stoi.get('<assistant>');
    this.spaceId=this.stoi.get('<space>'); this.nlId=this.stoi.get('<newline>');
  }
  encSpan(s,out){
    const cps=[...s]; let i=0;
    while(i<cps.length){
      const w=this.wsMap[cps[i]];
      if(w!==undefined){ out.push(w); i++; continue; }
      let hit=false;
      const max=Math.min(this.maxLen,cps.length-i);
      for(let L=max;L>=1;L--){ const sub=cps.slice(i,i+L).join(''); const id=this.stoi.get(sub); if(id!==undefined){ out.push(id); i+=L; hit=true; break; } }
      if(!hit){ out.push(this.unk); i++; }
    }
  }
  encode(text){
    const out=[]; let pos=0; this.spRe.lastIndex=0; let m;
    while((m=this.spRe.exec(text))!==null){
      if(m.index>pos) this.encSpan(text.slice(pos,m.index),out);
      out.push(this.stoi.get(m[0])); pos=m.index+m[0].length;
    }
    if(pos<text.length) this.encSpan(text.slice(pos),out);
    return out;
  }
  decodeOne(id){
    if(id===this.spaceId) return ' ';
    if(id===this.nlId) return '\n';
    const t=this.tokens[id]; if(t===undefined) return '';
    return this.spSet.has(t)?'':t;
  }
}
/* ---------- sampling (mirror of LMMoE.generate) ---------- */
function sampleNext(logitsIn, seq, promptLen, opt){
  const n=logitsIn.length; const lg=new Float32Array(logitsIn);
  if(!opt.greedy && opt.temp>0){ const t=Math.max(opt.temp,1e-5); for(let i=0;i<n;i++) lg[i]/=t; }
  if(opt.rep!==1){
    const seen=new Set(); for(let i=promptLen;i<seq.length;i++) seen.add(seq[i]);
    for(const t of seen){ if(lg[t]>0) lg[t]/=opt.rep; else lg[t]*=opt.rep; }
  }
  if(seq.length>=4){
    const a=seq[seq.length-3],b=seq[seq.length-2],c=seq[seq.length-1];
    for(let i=promptLen;i+3<seq.length;i++){ if(seq[i]===a&&seq[i+1]===b&&seq[i+2]===c) lg[seq[i+3]]=-Infinity; }
  }
  if(opt.greedy){ let bi=0,bv=-Infinity; for(let i=0;i<n;i++) if(lg[i]>bv){bv=lg[i];bi=i;} return bi; }
  // top-k=50 then top-p nucleus on masked logits
  const idx=Array.from({length:n},(_,i)=>i).sort((x,y)=>lg[y]-lg[x]);
  const cand=idx.slice(0,50);
  let mx=-Infinity; for(const i of cand) if(lg[i]>mx)mx=lg[i];
  let sum=0; const probs=cand.map(i=>{const e=Math.exp(lg[i]-mx); sum+=e; return e;});
  for(let i=0;i<probs.length;i++) probs[i]/=sum;
  let kept=[],cum=0;
  for(let i=0;i<cand.length;i++){ if(cum>opt.topP && kept.length>0) break; kept.push(i); cum+=probs[i]; }
  let tot=0; for(const i of kept) tot+=probs[i];
  let r=Math.random()*tot;
  for(const i of kept){ r-=probs[i]; if(r<=0) return cand[i]; }
  return cand[kept[kept.length-1]];
}
/* ---------- fp16 decode + int4 dequant (group64, low nibble first) ---------- */
function fp16(h){
  const s=(h>>15)&1, e=(h>>10)&31, f=h&1023; let v;
  if(e===0) v=(f/1024)*Math.pow(2,-14);
  else if(e===31) v=f?NaN:Infinity;
  else v=(1+f/1024)*Math.pow(2,e-15);
  return s?-v:v;
}
function dequant(entry,dataStart,blob){
  const shape=entry.s, n=shape.reduce((a,b)=>a*b,1);
  const out=new Float32Array(n); const off=dataStart+entry.o;
  if(entry.t==='f32'){ out.set(new Float32Array(blob.slice(off,off+n*4).buffer)); return out; }
  const inp=shape[1], outR=shape[0], ng=inp/64, half=inp>>1;
  const dv=new DataView(blob.buffer,blob.byteOffset,blob.byteLength);
  const scBase=off+entry.l;
  for(let r=0;r<outR;r++) for(let g=0;g<ng;g++){
    const sc=fp16(dv.getUint16(scBase+(r*ng+g)*2,true));
    for(let c0=0;c0<64;c0++){
      const c=g*64+c0, byte=blob[off+r*half+(c>>1)];
      const nib=(c&1)?(byte>>4):(byte&15);
      out[r*inp+c]=(nib<8?nib:nib-16)*sc;
    }
  }
  return out;
}
/* ================= WebGPU backend (hand kernels, dequantized f32 weights) ================= */
const WGSL_MV=`
struct P{out:u32,inp:u32};
@group(0)@binding(0) var<storage,read> W:array<f32>;
@group(0)@binding(1) var<storage,read> X:array<f32>;
@group(0)@binding(2) var<storage,read_write> Y:array<f32>;
@group(0)@binding(3) var<uniform> p:P;
@compute @workgroup_size(256) fn main(@builtin(global_invocation_id) g:vec3<u32>){
 let r=g.x; if(r>=p.out){return;}
 var s=0.0; let base=r*p.inp;
 for(var i=0u;i<p.inp;i++){ s+=W[base+i]*X[i]; }
 Y[r]=s;
}`;
const WGSL_NORM=`
struct P{n:u32};
@group(0)@binding(0) var<storage,read> Wt:array<f32>;
@group(0)@binding(1) var<storage,read> X:array<f32>;
@group(0)@binding(2) var<storage,read_write> Y:array<f32>;
@group(0)@binding(3) var<uniform> p:P;
@compute @workgroup_size(64) fn main(@builtin(local_invocation_id) l:vec3<u32>){
 if(l.x!=0u){return;}
 var ss=0.0; for(var i=0u;i<p.n;i++){ ss+=X[i]*X[i]; }
 let inv=1.0/sqrt(ss/f32(p.n)+1e-6);
 for(var i=0u;i<p.n;i++){ Y[i]=X[i]*inv*Wt[i]; }
}`;
const WGSL_EMB=`
@group(0)@binding(0) var<storage,read> E:array<f32>;
@group(0)@binding(1) var<storage,read_write> Y:array<f32>;
@group(0)@binding(2) var<uniform> p:vec2<u32>;
@compute @workgroup_size(256) fn main(@builtin(global_invocation_id) g:vec3<u32>){
 let i=g.x; if(i>=384u){return;} Y[i]=E[p.x*384u+i];
}`;
const WGSL_QKROPE=`
struct P{pos:u32,layer:u32};
@group(0)@binding(0) var<storage,read_write> Q:array<f32>;
@group(0)@binding(1) var<storage,read_write> K:array<f32>;
@group(0)@binding(2) var<storage,read> QN:array<f32>;
@group(0)@binding(3) var<storage,read> KN:array<f32>;
@group(0)@binding(4) var<storage,read> COS:array<f32>;
@group(0)@binding(5) var<storage,read> SIN:array<f32>;
@group(0)@binding(6) var<uniform> p:P;
@compute @workgroup_size(256) fn main(@builtin(global_invocation_id) g:vec3<u32>){
 let t=g.x; if(t>=224u){return;}
 var isQ=true; var head:u32; var j:u32;
 if(t<192u){ head=t/16u; j=t%16u; } else { isQ=false; head=(t-192u)/16u; j=t%16u; }
 let base=head*32u;
 var ss=0.0;
 for(var d=0u;d<32u;d++){ let v=select(K[base+d],Q[base+d],isQ); ss+=v*v; }
 let inv=1.0/sqrt(ss/32.0+1e-6);
 let wgt=select(KN[j],QN[j],isQ);
 let i1=base+j; let i2=base+j+16u;
 let x1=select(K[i1],Q[i1],isQ)*inv*wgt;
 let x2=select(K[i2],Q[i2],isQ)*inv*wgt;
 let c=COS[p.pos*16u+j]; let s=SIN[p.pos*16u+j];
 let r1=x1*c-x2*s; let r2=x2*c+x1*s;
 if(isQ){ Q[i1]=r1; Q[i2]=r2; } else { K[i1]=r1; K[i2]=r2; }
}`;
const WGSL_KVWRITE=`
struct P{pos:u32,layer:u32};
@group(0)@binding(0) var<storage,read> K:array<f32>;
@group(0)@binding(1) var<storage,read> V:array<f32>;
@group(0)@binding(2) var<storage,read_write> KC:array<f32>;
@group(0)@binding(3) var<storage,read_write> VC:array<f32>;
@group(0)@binding(4) var<uniform> p:P;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) g:vec3<u32>){
 let i=g.x; if(i>=64u){return;}
 let kh=i/32u; let d=i%32u;
 let dst=((p.layer*2u+kh)*1088u+p.pos)*32u+d;
 KC[dst]=K[i]; VC[dst]=V[i];
}`;
const WGSL_ATTN=`
struct P{pos:u32,layer:u32};
@group(0)@binding(0) var<storage,read> Q:array<f32>;
@group(0)@binding(1) var<storage,read> KC:array<f32>;
@group(0)@binding(2) var<storage,read> VC:array<f32>;
@group(0)@binding(3) var<storage,read_write> AO:array<f32>;
@group(0)@binding(4) var<uniform> p:P;
var<workgroup> sc:array<f32,1088>;
var<workgroup> red:array<f32,32>;
var<workgroup> mxw:f32;
var<workgroup> sumw:f32;
@compute @workgroup_size(32) fn main(@builtin(workgroup_id) wg:vec3<u32>,@builtin(local_invocation_id) l:vec3<u32>){
 let head=wg.x; let d=l.x; let kvh=head/6u;
 let qb=head*32u;
 let kb=(p.layer*2u+kvh)*1088u;
 if(d==0u){ mxw=-3.4e38; }
 workgroupBarrier();
 for(var t=0u;t<=p.pos;t++){
   red[d]=Q[qb+d]*KC[(kb+t)*32u+d];
   workgroupBarrier();
   for(var s=16u;s>0u;s>>=1u){ if(d<s){ red[d]+=red[d+s]; } workgroupBarrier(); }
   if(d==0u){ let v=red[0]*0.1767766952966369; sc[t]=v; if(v>mxw){ mxw=v; } }
   workgroupBarrier();
 }
 if(d==0u){
   var sm=0.0;
   for(var t=0u;t<=p.pos;t++){ let e=exp(sc[t]-mxw); sc[t]=e; sm+=e; }
   sumw=sm;
 }
 workgroupBarrier();
 var acc=0.0;
 for(var t=0u;t<=p.pos;t++){ acc+=sc[t]*VC[(kb+t)*32u+d]; }
 AO[qb+d]=acc/sumw;
}`;
const WGSL_BICROSS=`
@group(0)@binding(0) var<storage,read> X:array<f32>;
@group(0)@binding(1) var<storage,read> Q:array<f32>;
@group(0)@binding(2) var<storage,read_write> Y:array<f32>;
fn gelu(t:f32)->f32{ let c=0.7978845608028654; return 0.5*t*(1.0+tanh(c*(t+0.044715*t*t*t))); }
fn silu(t:f32)->f32{ return t/(1.0+exp(-t)); }
@compute @workgroup_size(256) fn main(@builtin(global_invocation_id) g:vec3<u32>){
 let i=g.x; if(i>=384u){return;}
 Y[i]=gelu(Q[i]*X[i]);
 Y[i+384u]=silu(Q[i+384u]*X[i]);
}`;
const WGSL_MUL=`
struct P{n:u32};
@group(0)@binding(0) var<storage,read> A:array<f32>;
@group(0)@binding(1) var<storage,read> B:array<f32>;
@group(0)@binding(2) var<storage,read_write> Y:array<f32>;
@group(0)@binding(3) var<uniform> p:P;
@compute @workgroup_size(256) fn main(@builtin(global_invocation_id) g:vec3<u32>){
 let i=g.x; if(i>=p.n){return;} Y[i]=A[i]*B[i];
}`;
const WGSL_AXPY=`
struct P{scale:f32,n:u32};
@group(0)@binding(0) var<storage,read> S:array<f32>;
@group(0)@binding(1) var<storage,read_write> Dst:array<f32>;
@group(0)@binding(2) var<uniform> p:P;
@compute @workgroup_size(256) fn main(@builtin(global_invocation_id) g:vec3<u32>){
 let i=g.x; if(i>=p.n){return;} Dst[i]+=p.scale*S[i];
}`;
const WGSL_ROUTER=`
@group(0)@binding(0) var<storage,read> W:array<f32>;
@group(0)@binding(1) var<storage,read> X:array<f32>;
@group(0)@binding(2) var<storage,read_write> Y:array<f32>;
@compute @workgroup_size(1) fn main(){
 for(var e=0u;e<6u;e++){
   var s=0.0;
   for(var i=0u;i<384u;i++){ s+=W[e*384u+i]*X[i]; }
   Y[e]=1.0/(1.0+exp(-s));
 }
}`;
class GpuBackend{
  constructor(header,dataStart,blobBytes,tensors){
    this.header=header; this.dataStart=dataStart; this.blob=blobBytes;
    this.tmap=new Map(tensors.map(t=>[t.n,t]));
    this.W=new Map(); this.cpu=new Map();
  }
  reset(){}
  mkBuf(size,usage){ return this.device.createBuffer({size:size<4?4:size,usage:usage}); }
  mkUB(data){ const b=this.mkBuf(data.byteLength,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST); this.device.queue.writeBuffer(b,0,data); return b; }
  pu(scale,n){ const ab=new ArrayBuffer(8); const dv=new DataView(ab); dv.setFloat32(0,scale,true); dv.setUint32(4,n,true); return ab; }
  actBuf(n){ return this.mkBuf(n*4,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC); }
  bg(pipe,entries){ return this.device.createBindGroup({layout:pipe.getBindGroupLayout(0),entries:entries.map(([b,buffer])=>({binding:b,resource:{buffer}}))}); }
  pipe(code){ return this.device.createComputePipeline({layout:'auto',compute:{module:this.device.createShaderModule({code}),entryPoint:'main'}}); }
  regMV(name,xBuf,yBuf){
    const e=this.tmap.get(name); const out=e.s[0], inp=e.s[1];
    const pub=this.mkUB(new Uint32Array([out,inp]));
    const bg=this.bg(this.pMV,[[0,this.W.get(name)],[1,xBuf],[2,yBuf],[3,pub]]);
    return {bg,out,inp};
  }
  runMV(pass,site){ pass.setPipeline(this.pMV); pass.setBindGroup(0,site.bg); pass.dispatchWorkgroups(Math.ceil(site.out/256)); }
  regNorm(wName,xBuf,yBuf){
    const n=this.tmap.get(wName).s[0];
    const pub=this.mkUB(new Uint32Array([n]));
    return this.bg(this.pNorm,[[0,this.W.get(wName)],[1,xBuf],[2,yBuf],[3,pub]]);
  }
  runNorm(pass,bg){ pass.setPipeline(this.pNorm); pass.setBindGroup(0,bg); pass.dispatchWorkgroups(1); }
  regAxpy(srcBuf,pub){ return {bg:this.bg(this.pAxpy,[[0,srcBuf],[1,this.A.h],[2,pub]]),pub}; }
  runAxpy(pass,site){ pass.setPipeline(this.pAxpy); pass.setBindGroup(0,site.bg); pass.dispatchWorkgroups(2); }
  ffnBundle(prefix,inter){
    const g=prefix;
    const mulPub=this.mkUB(new Uint32Array([inter]));
    return {
      q:this.regMV(g+'.q',this.A.x2,this.A.qw),
      gate:this.regMV(g+'.gate',this.A.bf,this.A.gt),
      up:this.regMV(g+'.up',this.A.x2,this.A.up),
      down:this.regMV(g+'.down',this.A.pr,this.A.dn),
      mulBg:this.bg(this.pMul,[[0,this.A.gt],[1,this.A.up],[2,this.A.pr],[3,mulPub]]),
      inter,
    };
  }
  encFFN(pass,f,addSite){
    this.runMV(pass,f.q);
    pass.setPipeline(this.pBicross); pass.setBindGroup(0,this.bgBicross); pass.dispatchWorkgroups(2);
    this.runMV(pass,f.gate); this.runMV(pass,f.up);
    pass.setPipeline(this.pMul);
    pass.setBindGroup(0,f.mulBg);
    pass.dispatchWorkgroups(Math.ceil(f.inter/256));
    this.runMV(pass,f.down);
    this.runAxpy(pass,addSite);
  }
  beginSeg(){ this.enc=this.device.createCommandEncoder(); return this.enc.beginComputePass(); }
  async endSeg(pass){ pass.end(); this.device.queue.submit([this.enc.finish()]); this.enc=null; }
  async init(onprog){
    const ad=await navigator.gpu.requestAdapter();
    if(!ad) throw new Error('无 WebGPU 适配器');
    this.device=await ad.requestDevice();
    this.pMV=this.pipe(WGSL_MV); this.pNorm=this.pipe(WGSL_NORM); this.pEmb=this.pipe(WGSL_EMB);
    this.pQk=this.pipe(WGSL_QKROPE); this.pKvw=this.pipe(WGSL_KVWRITE); this.pAttn=this.pipe(WGSL_ATTN);
    this.pBicross=this.pipe(WGSL_BICROSS); this.pMul=this.pipe(WGSL_MUL); this.pAxpy=this.pipe(WGSL_AXPY);
    this.pRouter=this.pipe(WGSL_ROUTER);
    // upload weights
    let cnt=0;
    for(const [name,e] of this.tmap){
      const arr=dequant(e,this.dataStart,this.blob);
      this.cpu.set(name,arr);
      const buf=this.mkBuf(arr.byteLength,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST);
      this.device.queue.writeBuffer(buf,0,arr);
      this.W.set(name,buf);
      if(++cnt%40===0) onprog&&onprog('正在上传权重到 GPU…');
    }
    // cos/sin tables
    const cosT=new Float32Array(MAXPOS*16), sinT=new Float32Array(MAXPOS*16);
    for(let p=0;p<MAXPOS;p++) for(let j=0;j<16;j++){
      const a=p*Math.pow(1e6,-2*j/32); cosT[p*16+j]=Math.cos(a); sinT[p*16+j]=Math.sin(a);
    }
    const mkTab=a=>{ const b=this.mkBuf(a.byteLength,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST); this.device.queue.writeBuffer(b,0,a); return b; };
    this.cosB=mkTab(cosT); this.sinB=mkTab(sinT);
    const A={}; this.A=A;
    for(const [nm,n] of [['h',D],['xn',D],['q',D],['k',64],['v',64],['ao',D],['ot',D],['x2',D],['qw',768],['bf',768],['gt',1152],['up',1152],['pr',1152],['dn',D],['rout',6],['logits',VOC]])
      A[nm]=this.actBuf(n);
    this.kcache=this.actBuf(LAYERS*KVH*MAXPOS*HD);
    this.vcache=this.actBuf(LAYERS*KVH*MAXPOS*HD);
    this.stgR=this.mkBuf(6*4,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST);
    this.stgL=this.mkBuf(VOC*4,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST);
    this.tokUB=this.mkUB(new Uint32Array([0,0]));
    this.bgBicross=this.bg(this.pBicross,[[0,A.x2],[1,A.qw],[2,A.bf]]);
    this.bgEmb=this.bg(this.pEmb,[[0,this.W.get('embed')],[1,A.h],[2,this.tokUB]]);
    this.axpy1Pub=this.mkUB(this.pu(1,384)); // scale1, n=384
    // per-layer sites
    this.layers=[];
    for(let i=0;i<LAYERS;i++){
      const ub=this.mkUB(new Uint32Array([0,i])); // pos rewritten per token
      const lay={
        ub,
        normIn:this.regNorm('L'+i+'.normIn',A.h,A.xn),
        normPost:this.regNorm('L'+i+'.normPost',A.h,A.x2),
        q:this.regMV('L'+i+'.q',A.xn,A.q),
        k:this.regMV('L'+i+'.k',A.xn,A.k),
        v:this.regMV('L'+i+'.v',A.xn,A.v),
        o:this.regMV('L'+i+'.o',A.ao,A.ot),
        qk:this.bg(this.pQk,[[0,A.q],[1,A.k],[2,this.W.get('L'+i+'.qn')],[3,this.W.get('L'+i+'.kn')],[4,this.cosB],[5,this.sinB],[6,ub]]),
        kvw:this.bg(this.pKvw,[[0,A.k],[1,A.v],[2,this.kcache],[3,this.vcache],[4,ub]]),
        attn:this.bg(this.pAttn,[[0,A.q],[1,this.kcache],[2,this.vcache],[3,A.ao],[4,ub]]),
        axO:this.regAxpy(A.ot,this.axpy1Pub),
      };
      if(i>=6&&i<=9){
        lay.router=this.bg(this.pRouter,[[0,this.W.get('L'+i+'.routerW')],[1,A.x2],[2,A.rout]]);
        lay.ebias=this.cpu.get('L'+i+'.routerB');
      }
      this.layers.push(lay);
    }
    // FFN groups
    this.groups=[]; this.experts=[];
    const grpName=(g,e)=> e===undefined?('G'+g):('G'+g+'E'+e);
    for(let g=0;g<6;g++){
      const main=this.ffnBundle(grpName(g),1152);
      main.add=this.regAxpy(A.dn,this.axpy1Pub);
      this.groups.push(main);
      if(g===3||g===4){
        const ex=[];
        for(let e=0;e<6;e++){
          const f=this.ffnBundle(grpName(g,e),384);
          f.pub=this.mkUB(this.pu(1,384)); // overwritten per token with expert weight
          f.add=this.regAxpy(A.dn,f.pub);
          ex.push(f);
        }
        this.experts[g]=ex;
      }
    }
    this.normFinal=this.regNorm('finalNorm',A.h,A.xn);
    this.lm=this.regMV('embed',A.xn,A.logits);
  }
  encLayerAttn(pass,i){
    const L=this.layers[i], A=this.A;
    this.runNorm(pass,L.normIn);
    this.runMV(pass,L.q); this.runMV(pass,L.k); this.runMV(pass,L.v);
    pass.setPipeline(this.pQk); pass.setBindGroup(0,L.qk); pass.dispatchWorkgroups(1);
    pass.setPipeline(this.pKvw); pass.setBindGroup(0,L.kvw); pass.dispatchWorkgroups(1);
    pass.setPipeline(this.pAttn); pass.setBindGroup(0,L.attn); pass.dispatchWorkgroups(12);
    this.runMV(pass,L.o);
    this.runAxpy(pass,L.axO);
    this.runNorm(pass,L.normPost);
  }
  async forward(token,pos){
    const A=this.A, q=this.device.queue;
    q.writeBuffer(this.tokUB,0,new Uint32Array([token,0]));
    for(let i=0;i<LAYERS;i++) q.writeBuffer(this.layers[i].ub,0,new Uint32Array([pos,i]));
    let pass=this.beginSeg();
    pass.setPipeline(this.pEmb); pass.setBindGroup(0,this.bgEmb); pass.dispatchWorkgroups(2);
    for(let i=0;i<LAYERS;i++){
      this.encLayerAttn(pass,i);
      const g=(i/2)|0;
      if(i<6||i>9){
        this.encFFN(pass,this.groups[g],this.groups[g].add);
      } else {
        const L=this.layers[i];
        pass.setPipeline(this.pRouter); pass.setBindGroup(0,L.router); pass.dispatchWorkgroups(1);
        this.encFFN(pass,this.groups[g],this.groups[g].add); // shared expert, independent of router
        pass.end();
        this.enc.copyBufferToBuffer(A.rout,0,this.stgR,0,24);
        q.submit([this.enc.finish()]);
        await this.stgR.mapAsync(GPUMapMode.READ);
        const raw=new Float32Array(this.stgR.getMappedRange().slice(0));
        this.stgR.unmap();
        const sel=[]; for(let e=0;e<6;e++) sel.push([raw[e]+L.ebias[e],e,raw[e]]);
        sel.sort((a,b)=>b[0]-a[0]);
        const top=sel.slice(0,2), wsum=top[0][2]+top[1][2]+1e-6;
        pass=this.beginSeg();
        for(const [,ei,w] of top){
          const f=this.experts[g][ei];
          q.writeBuffer(f.pub,0,this.pu(w/wsum,384));
          this.encFFN(pass,f,f.add);
        }
      }
    }
    this.runNorm(pass,this.normFinal);
    this.runMV(pass,this.lm);
    pass.end();
    this.enc.copyBufferToBuffer(A.logits,0,this.stgL,0,VOC*4);
    q.submit([this.enc.finish()]);
    await this.stgL.mapAsync(GPUMapMode.READ);
    const out=new Float32Array(this.stgL.getMappedRange().slice(0));
    this.stgL.unmap();
    return out;
  }
}
/* ================= WASM backend (C engine, zig cc wasm32-freestanding) ================= */
class WasmBackend{
  async init(blobBytes,onprog){
    onprog&&onprog('正在加载 WASM 推理引擎…');
    const bytes=await fetchRobust('./engine.wasm');
    this.inst=await WebAssembly.instantiate(bytes,{env:{}}).catch(async e=>{
      // stub missing imports with no-ops if engine referenced any
      return WebAssembly.instantiate(bytes,{env:new Proxy({},{get:()=>(()=>0)})});
    });
    const exp=this.inst.instance?this.inst.instance.exports:this.inst.exports;
    try{ exp.__wasm_call_ctors&&exp.__wasm_call_ctors(); }catch(e){}
    this.exp=exp; this.mem=exp.memory;
    const ptr=exp.blob_ptr();
    let need=ptr+blobBytes.length+1024*1024;
    while(this.mem.buffer.byteLength<need){ const before=this.mem.buffer.byteLength; this.mem.grow(1); if(this.mem.buffer.byteLength===before) break; }
    new Uint8Array(this.mem.buffer,ptr,blobBytes.length).set(blobBytes);
    exp.init(ptr);
  }
  forward(token,pos){
    const p=this.exp.forward(token,pos);
    return new Float32Array(this.mem.buffer,p,VOC).slice();
  }
}
/* ================= app ================= */
let header=null, dataStart=0, blob=null, tok=null;
let backend=null, backendKind='wasm', backendMode='auto';
let history=[]; let generating=false, stopFlag=false;
const settings=()=>({
  greedy:$('swGreedy').checked,
  temp:sliderNum($('slTemp'),0.7),
  topP:sliderNum($('slTopP'),0.9),
  rep:sliderNum($('slRep'),1.08),
  maxNew:Math.round(sliderNum($('slMax'),160)),
});
function setStatus(){ $('status').textContent = backend?((backendKind==='gpu'?'WebGPU':'WASM')+' · 就绪'):'未就绪'; }
async function loadBackend(blobBytes, mode, onprog){
  if(backend&&backend.release) await backend.release();
  if(mode==='gpu'||mode==='auto'){
    if(navigator.gpu){
      try{ const bk=new GpuBackend(header,dataStart,blobBytes,header.tensors); await bk.init(onprog); backend=bk; backendKind='gpu'; setStatus(); return 'gpu'; }
      catch(err){ console.error(err); if(mode==='gpu') throw err; snack('WebGPU 初始化失败，已回退 WASM：'+err.message); }
    } else if(mode==='gpu') throw new Error('浏览器不支持 WebGPU');
  }
  const wb=new WasmBackend(); await wb.init(blobBytes,onprog); backend=wb; backendKind='wasm'; setStatus(); return 'wasm';
}
function addMsg(role,text){
  $('emptyHint')?.remove();
  const row=document.createElement('div'); row.className='row '+role;
  const box=document.createElement('div');
  const who=document.createElement('div'); who.className='who'; who.textContent=role==='user'?'你':'沅沅';
  const bub=document.createElement('div'); bub.className='bubble'; bub.textContent=text;
  box.appendChild(who); box.appendChild(bub); row.appendChild(box); $('messages').appendChild(row);
  $('messages').scrollTop=$('messages').scrollHeight;
  return bub;
}
function buildPromptIds(){
  let s='<bos>';
  if($('swCtx').checked){ const c=$('ctx').value.trim(); if(c) s+='<user>'+c+'<sep>'; }
  for(const h of history){ s+=(h.role==='user'?'<user>':'<assistant>')+h.text+'<sep>'; }
  s+='<assistant>';
  let ids=tok.encode(s);
  if(ids.length>MAXPOS-64){ ids=ids.slice(ids.length-(MAXPOS-64)); ids[0]=tok.bos; }
  return ids;
}
async function generateReply(){
  const opt=settings();
  const promptIds=buildPromptIds(); const promptLen=promptIds.length;
  const seq=promptIds.slice();
  const bub=addMsg('assistant','…'); let text=''; let pos=0; let logits=null;
  const t0=performance.now(); let nGen=0;
  stopFlag=false; generating=true; $('btnStop').style.display=''; $('btnSend').style.display='none';
  try{
    backend.reset&&backend.reset();
    for(const id of promptIds){ if(stopFlag) break; logits=await backend.forward(id,pos++); }
    while(!stopFlag && logits && nGen<opt.maxNew && pos<MAXPOS){
      const nxt=sampleNext(logits,seq,promptLen,opt);
      seq.push(nxt); nGen++;
      if(nxt===tok.eos||nxt===tok.sep) break;
      text+=tok.decodeOne(nxt); bub.textContent=text||'…';
      $('messages').scrollTop=$('messages').scrollHeight;
      if(pos>=MAXPOS) break;
      logits=await backend.forward(nxt,pos++);
    }
  }catch(e){ console.error(e); bub.textContent=text+'\n[错误] '+e.message; snack('推理错误：'+e.message); }
  finally{
    generating=false; $('btnStop').style.display='none'; $('btnSend').style.display='';
    const dt=(performance.now()-t0)/1000;
    setStatus(); $('status').textContent=`${backendKind==='gpu'?'WebGPU':'WASM'} · ${nGen>0?(nGen/dt).toFixed(1):'0'} tok/s`;
    if(text.trim()) history.push({role:'assistant',text:text});
    if(!text.trim()&&bub.textContent==='…') bub.textContent='（它没有说话）';
  }
}
async function send(){
  if(generating) return;
  const inp=$('inp'); const q=inp.value.trim(); if(!q) return;
  if(!backend){ snack('模型尚未加载完成'); return; }
  inp.value='';
  history.push({role:'user',text:q}); addMsg('user',q);
  // backend switch takes effect on next send
  const want=backendMode;
  if((want==='gpu'&&backendKind!=='gpu')||(want==='wasm'&&backendKind!=='wasm')){
    $('loadMsg').textContent='正在切换后端…'; $('loading').classList.remove('hide');
    try{ await loadBackend(blob,want,m=>$('loadMsg').textContent=m); }
    catch(e){ snack('后端切换失败：'+e.message); }
    $('loading').classList.add('hide');
  }
  await generateReply();
}
async function boot(){
  try{
    $('loadMsg').textContent='正在下载并解压模型权重（int4，约 14MB）…';
    blob=await decompressBlob(m=>$('loadMsg').textContent=m);
    const dv=new DataView(blob.buffer,blob.byteOffset,blob.byteLength);
    const hlen=dv.getUint32(4,true); dataStart=8+hlen;
    header=JSON.parse(new TextDecoder().decode(blob.subarray(8,8+hlen)));
    tok=new Tok(header);
    $('loadMsg').textContent='正在初始化推理后端…';
    await loadBackend(blob,backendMode,m=>$('loadMsg').textContent=m);
    $('loading').classList.add('hide');
    snack('模型加载完成（'+(backendKind==='gpu'?'WebGPU':'WASM')+'）');
  }catch(e){
    console.error(e);
    $('loadMsg').innerHTML='加载失败：'+e.message+'<br>请检查网络后刷新重试（权重 weights.bin 约 14MB，UI 组件走 CDN）。';
  }
}
/* UI wiring */
function sliderNum(el,def){ let v=null; const th=el.querySelector?el.querySelector('m3e-slider-thumb'):null; if(th){ v=(th.value!==undefined&&th.value!==null&&th.value!=='')?th.value:th.getAttribute('value'); } if(v===null||v===undefined||v==='') v=(el.value!==undefined&&el.value!==null&&el.value!=='')?el.value:el.getAttribute('value'); const n=parseFloat(v); return isNaN(n)?def:n; }
function sliderVal(id,vid,fmt){ const el=$(id); const upd=()=>{ const v=sliderNum(el,0); $(vid).textContent=fmt(v); const th=el.querySelector('m3e-slider-thumb'); if(th){ try{th.value=v;}catch(e){} th.setAttribute('value',String(v)); } }; el.addEventListener('input',upd); el.addEventListener('change',upd); upd(); }
sliderVal('slTemp','vTemp',v=>v.toFixed(2)); sliderVal('slTopP','vTopP',v=>v.toFixed(2));
sliderVal('slRep','vRep',v=>v.toFixed(2)); sliderVal('slMax','vMax',v=>String(Math.round(v)));
$('swGreedy').addEventListener('change',e=>{ $('slTemp').style.opacity=e.target.checked?0.4:1; });
$('swCtx').addEventListener('change',e=>{ $('ctxWrap').style.display=e.target.checked?'':'none'; });
if(window.innerWidth<=820) $('dc').removeAttribute('end'); // 窄屏默认收起抽屉，桌面端默认展开（end 属性）
document.querySelectorAll('#backendSeg m3e-button').forEach(btn=>{
  btn.addEventListener('click',()=>{ // 选中态由 button-group（单选）原生管理，这里只同步后端模式
    backendMode=btn.dataset.mode||'auto';
    $('backendVal').textContent=backendMode==='auto'?'自动（优先 WebGPU）':backendMode==='gpu'?'WebGPU':'WASM';
  });
});
function newChat(){ if(generating) stopFlag=true; history=[]; $('messages').innerHTML=''; const d=document.createElement('div'); d.className='empty'; d.id='emptyHint'; d.innerHTML='新对话已开始<br>试试问它问题'; $('messages').appendChild(d); }
$('btnNew').addEventListener('click',newChat); $('btnNew2').addEventListener('click',newChat);
$('btnAbout').addEventListener('click',()=>{ const d=$('aboutDlg'); if(d&&d.show) d.show(); else if(d) d.setAttribute('open',''); });
$('btnAboutClose').addEventListener('click',()=>{ const d=$('aboutDlg'); if(d&&d.hide) d.hide(); else if(d) d.removeAttribute('open'); });
$('btnSend').addEventListener('click',send);
$('btnStop').addEventListener('click',()=>{ stopFlag=true; });
$('inp').addEventListener('keydown',e=>{ if(e.key==='Enter'&&(e.ctrlKey||e.metaKey)){ e.preventDefault(); send(); } });
document.querySelectorAll('.chip').forEach(c=>c.addEventListener('click',()=>{ $('inp').value=(((c.label!==undefined&&c.label!==null)?c.label:c.textContent)||'').trim(); send(); }));
boot();
