// CR-78 drum engine. Factory alignment values (Roland CR-78 service notes, 1979)
// with envelope shapes measured from a real unit. Runs in an AudioWorklet or a ScriptProcessor fallback.
var TAU2 = 6.283185307179586;
class Bq {
  constructor(){ this.b0=1;this.b1=0;this.b2=0;this.a1=0;this.a2=0;this.z1=0;this.z2=0; }
  _set(b0,b1,b2,a0,a1,a2){ this.b0=b0/a0;this.b1=b1/a0;this.b2=b2/a0;this.a1=a1/a0;this.a2=a2/a0; return this; }
  bp(sr,f,q){ f=Math.min(f,sr*0.45); var w=TAU2*f/sr,c=Math.cos(w),al=Math.sin(w)/(2*q); return this._set(al,0,-al,1+al,-2*c,1-al); }
  hp(sr,f,q){ f=Math.min(f,sr*0.45); var w=TAU2*f/sr,c=Math.cos(w),al=Math.sin(w)/(2*q); return this._set((1+c)/2,-(1+c),(1+c)/2,1+al,-2*c,1-al); }
  run(x){ var y=this.b0*x+this.z1; this.z1=this.b1*x-this.a1*y+this.z2; this.z2=this.b2*x-this.a2*y; return y; }
}
class Hp1 { // one-pole high-pass
  constructor(sr,f){ this.a=1/(1+TAU2*f/sr); this.x1=0; this.y=0; }
  run(x){ this.y=this.a*(this.y+x-this.x1); this.x1=x; return this.y; }
}
class Sq { // polyBLEP square, free-running phase
  constructor(f,sr){ this.p=Math.random(); this.dt=f/sr; }
  blep(t){ var dt=this.dt; if(t<dt){t/=dt;return t+t-t*t-1;} if(t>1-dt){t=(t-1)/dt;return t*t+t+t+1;} return 0; }
  run(){ var p=this.p, v=(p<0.5?1:-1)+this.blep(p)-this.blep((p+0.5)%1); p+=this.dt; if(p>=1)p-=1; this.p=p; return v; }
}
class Ring { // struck resonator: decaying sine, fixed pitch with a short settle
  constructor(sr,f,tau,att,drift,driftT){
    this.sr=sr;this.f=f;this.ph=0;this.env=1;this.kd=Math.exp(-1/(tau*sr));
    this.a=att>0?0:1;this.ka=att>0?1-Math.exp(-1/(att*sr)):1;
    this.dr=drift||0;this.kdr=Math.exp(-1/((driftT||0.001)*sr));
  }
  run(){ this.a+=(1-this.a)*this.ka; this.ph+=this.f*(1+this.dr)/this.sr; if(this.ph>=1)this.ph-=1; this.dr*=this.kdr;
    var v=Math.sin(TAU2*this.ph)*this.env*this.a; this.env*=this.kd; return v; }
  get alive(){ return this.env>2e-4; }
}
class TEnv { // capacitor discharge through a transistor threshold: flat-topped, abrupt end
  constructor(sr,tau,th,sat){ this.e=1;this.k=Math.exp(-1/(tau*sr));this.th=th;this.sat=sat; }
  run(){ var g=(this.e-this.th)/(1-this.th)*this.sat; this.e*=this.k; return g>1?1:(g<0?0:g); }
  get alive(){ return this.e>this.th; }
}
class Exp { // attack + exponential decay
  constructor(sr,att,tau){ this.a=0;this.ka=att>0?1-Math.exp(-1/(att*sr)):1;this.e=1;this.k=Math.exp(-1/(tau*sr)); }
  run(){ this.a+=(1-this.a)*this.ka; var v=this.a*this.e; this.e*=this.k; return v; }
  get alive(){ return this.e>2e-4; }
}
class Res2 { // two-pole resonator for repeated excitation (guiro tank)
  constructor(sr,f,tau){ var r=Math.exp(-1/(tau*sr)),w=TAU2*f/sr; this.c1=2*r*Math.cos(w);this.c2=-r*r;this.g=(1-r*r);this.y1=0;this.y2=0; }
  run(x){ var y=this.c1*this.y1+this.c2*this.y2+this.g*x; this.y2=this.y1; this.y1=y; return y; }
}

// Factory figures: pitch (Hz), decay (s, to about -30 dB) and level (Vpp, factory alignment table)
var CR78 = {
  BD:{f:62.5, lvl:0.4}, SD:{f:340, lvl:0.4}, RS:{f:1480, lvl:0.8}, CL:{f:2630, lvl:0.15},
  HB:{f:600, lvl:0.15}, LB:{f:400, lvl:0.15}, LC:{f:208, lvl:0.3}, CB:{f:800, f2:555, lvl:0.2},
  HH:{f:8200, lvl:0.4}, CY:{f:9098, lvl:0.4}, MA:{f:5000, lvl:0.4}, TB:{f:4900, lvl:0.25},
  GU:{f:6126, lvl:0.3}, MB:{lvl:0.35}
};
var DRUM_IDS = ['BD','SD','RS','CL','HB','LB','LC','CB','HH','CY','MA','TB','GU'];

class DrumCore {
  constructor(sr){
    this.sr=sr; this.q=[]; this.act={}; this.seed=22222;
    this.mbo=[new Sq(6170,sr),new Sq(5620,sr),new Sq(4080,sr)];
    this.p={acc:70,metal:0,guRate:0,guLen:0,v:{}};
    for (var i=0;i<DRUM_IDS.length;i++) this.p.v[DRUM_IDS[i]]={lvl:80,tune:0,dec:50,pan:0,dly:30,rev:30};
  }
  msg(d){
    if(d.type==='p') this.p=d.p;
    else if(d.type==='e'){ for(var i=0;i<d.ev.length;i++){ var e=d.ev[i]; this.q.push({f:Math.round(e.t*this.sr),id:e.id,a:e.a}); } this.q.sort(function(a,b){return a.f-b.f;}); }
    else if(d.type==='stop'){ this.q.length=0; }
  }
  noise(){ var x=this.seed; x^=x<<13; x^=x>>>17; x^=x<<5; this.seed=x>>>0; return (this.seed/2147483648)-1; }
  gains(id, acc, lvlMul){
    var vp=this.p.v[id]||{lvl:80,pan:0,dly:0,rev:0};
    var g=1.1*CR78[id].lvl*(vp.lvl/80)*(acc?1:1-0.6*this.p.acc/100)*(lvlMul||1);
    var pan=(vp.pan/50+1)*Math.PI/4, gl=g*Math.cos(pan), gr=g*Math.sin(pan);
    return {gl:gl,gr:gr,dl:gl*vp.dly/100,dr:gr*vp.dly/100,rl:gl*vp.rev/100,rr:gr*vp.rev/100};
  }
  make(id, acc){
    var sr=this.sr, vp=this.p.v[id]||{tune:0,dec:50}, r=Math.pow(2,(vp.tune||0)/12), dm=Math.pow(2,((vp.dec==null?50:vp.dec)-50)/25), F=CR78[id], self=this;
    var spike=function(tau,hpf){ var e=1,k=Math.exp(-1/(tau*sr)),h=new Hp1(sr,hpf); return function(){ var v=h.run(e); e*=k; return v; }; };
    switch(id){
      case 'BD': { var b=new Ring(sr,F.f*r,0.038*dm,0.0015,0.15,0.004), ck=spike(0.0003,200), cl=acc?0.55:0.4;
        return {run:function(){ return b.run()+cl*ck(); }, get alive(){return b.alive;}}; }
      case 'HB': case 'LB': case 'LC': {
        var tau=(id==='LC'?0.0566:0.0151)*dm, b2=new Ring(sr,F.f*r,tau,0.0003,0.03,0.003), ck2=spike(0.0002,400);
        return {run:function(){ return b2.run()+0.15*ck2(); }, get alive(){return b2.alive;}}; }
      case 'SD': { var bd=new Ring(sr,F.f*r,0.0065*dm,0.0003,0.05,0.002), bp=new Bq().bp(sr,4700*r,0.7), hp=new Hp1(sr,2000), t=0, dt=1/sr;
        var tp=acc?0:0.035*dm, tau2=(acc?0.086:0.036)*dm, th=0.4, nl=acc?0.55:0.7;
        return {run:function(){ var g; if(t<tp){ var x=t/tp; g=x*x; } else { var e=Math.exp(-(t-tp)/tau2); g=(e-th)/(1-th); if(g<0)g=0; }
            t+=dt; return bd.run()+nl*g*hp.run(bp.run(self.nz)); },
          get alive(){ return t<tp+tau2*0.95 || bd.alive; }}; }
      case 'RS': { var br=new Ring(sr,F.f*r,0.00145*dm,0,0,0), te=1, tk=Math.exp(-1/(0.0015*sr));
        return {run:function(){ var v=br.run()+0.6*te; te*=tk; return v; }, get alive(){return br.alive||te>2e-4;}}; }
      case 'CL': { var bc=new Ring(sr,F.f*r,0.0052*dm,0,0,0); return {run:function(){return bc.run();}, get alive(){return bc.alive;}}; }
      case 'CB': { var s1=new Sq(F.f*r,sr), s2=new Sq(F.f2*r,sr), bb=new Bq().bp(sr,680*r,2), en=new Exp(sr,0.003,0.023*dm), o=Math.tanh(0.3);
        s1.p=0; s2.p=0;
        return {run:function(){ var x=bb.run((s1.run()+s2.run())*0.5); return 1.9*(Math.tanh(1.4*x+0.3)-o)*en.run(); }, get alive(){return en.alive;}}; }
      case 'HH': { var bh=new Bq().bp(sr,F.f*r,3), eh=new TEnv(sr,0.027*dm,0.40,1.3);
        return {run:function(){ return 1.65*bh.run(self.nz)*eh.run(); }, get alive(){return eh.alive;}}; }
      case 'CY': { var by=new Bq().bp(sr,F.f*r,5), hy=new Hp1(sr,6000), ey=new TEnv(sr,0.564*dm,0.50,1.25);
        return {run:function(){ return 2.7*hy.run(by.run(self.nz))*ey.run(); }, get alive(){return ey.alive;}}; }
      case 'MA': { var bm=new Bq().hp(sr,F.f*r,0.7), em=new TEnv(sr,0.0082*dm,0.36,1.2);
        return {run:function(){ return 0.87*bm.run(self.nz)*em.run(); }, get alive(){return em.alive;}}; }
      case 'TB': { var bt=new Bq().bp(sr,F.f*r,8), et=new Exp(sr,0.004,0.064*dm), first=true;
        return {run:function(){ var x=self.nz*0.6; if(first){x+=6;first=false;} return 6.2*bt.run(x)*et.run(); }, get alive(){return et.alive;}}; }
      case 'GU': { var rate=(self.p.guRate?125:77), len=(self.p.guLen?0.82:0.27)*dm, rz=new Res2(sr,F.f*r,0.0013), tt=0, dt2=1/sr, next=0, dbl=-1;
        return {run:function(){ var x=0;
            if(tt>=next && tt<len){ x=1; if(Math.random()<0.25) dbl=tt+0.003; next=tt+(1/rate)*(0.92+Math.random()*0.16); }
            if(dbl>0 && tt>=dbl){ x+=0.5; dbl=-1; }
            var env=tt<0.015?tt/0.015:(tt>len*0.75?Math.max(0,(len-tt)/(len*0.25)):1);
            tt+=dt2; return 23*rz.run(x*env); },
          get alive(){ return tt<len+0.01; }}; }
      case 'MB': { var o3=this.mbo, bm2=new Bq().bp(sr,6000,2.5), eb=new Exp(sr,0.003,0.02);
        return {run:function(){ var x=(o3[0].run()+o3[1].run()+o3[2].run())/3; return 0.9*bm2.run(Math.tanh(1.5*x))*eb.run(); }, get alive(){return eb.alive;}}; }
    }
    return null;
  }
  fire(e){
    var v=this.make(e.id,e.a); if(!v) return;
    var g=this.gains(e.id,e.a); for(var k in g) v[k]=g[k];
    this.act[e.id]=v;
    if((e.id==='HH'||e.id==='CY') && this.p.metal>0){
      var m=this.make('MB',e.a), gm=this.gains(e.id,e.a,(CR78.MB.lvl/CR78[e.id].lvl)*this.p.metal/100);
      for(var k2 in gm) m[k2]=gm[k2]; this.act['MB']=m;
    }
  }
  render(o,n,start){
    for(var c=0;c<6;c++) o[c].fill(0);
    var ids=Object.keys(this.act);
    for(var i=0;i<n;i++){
      var fr=start+i;
      while(this.q.length && this.q[0].f<=fr){ this.fire(this.q.shift()); ids=Object.keys(this.act); }
      this.nz=this.noise();
      for(var j=0;j<ids.length;j++){
        var v=this.act[ids[j]]; if(!v) continue;
        var s=v.run();
        o[0][i]+=s*v.gl; o[1][i]+=s*v.gr; o[2][i]+=s*v.dl; o[3][i]+=s*v.dr; o[4][i]+=s*v.rl; o[5][i]+=s*v.rr;
      }
    }
    for(var j2=0;j2<ids.length;j2++){ var a=this.act[ids[j2]]; if(a && !a.alive) delete this.act[ids[j2]]; }
  }
}

// ---- Dattorro plate reverb (J. Dattorro, "Effect Design Part 1", JAES 1997) with modulated tank ----
class DL {
  constructor(n){ this.b=new Float32Array(n); this.n=n; this.w=0; }
  push(x){ this.b[this.w]=x; this.w=this.w+1===this.n?0:this.w+1; }
  tap(k){ var i=this.w-k; if(i<0)i+=this.n; return this.b[i]; }
  tapF(k){ var i=Math.floor(k), f=k-i; return this.tap(i)*(1-f)+this.tap(i+1)*f; }
}
class Plate {
  constructor(sr){
    this.sr=sr; var s=sr/29761, R=function(x){return Math.max(1,Math.round(x*s));};
    this.s=s; this.R=R;
    this.pre=new DL(R(1500)+4); this.preD=Math.round(sr*0.012);
    this.id=[R(142),R(107),R(379),R(277)].map(function(d){return {l:new DL(d+2),d:d};});
    this.idg=[0.75,0.75,0.625,0.625];
    this.exc=16*s;
    this.ma1={l:new DL(R(672)+Math.ceil(2*this.exc)+4),d:R(672)}; this.ma2={l:new DL(R(908)+Math.ceil(2*this.exc)+4),d:R(908)};
    this.d1={l:new DL(R(4453)+2),d:R(4453)}; this.d2={l:new DL(R(3720)+2),d:R(3720)};
    this.d3={l:new DL(R(4217)+2),d:R(4217)}; this.d4={l:new DL(R(3163)+2),d:R(3163)};
    this.a2={l:new DL(R(1800)+2),d:R(1800)}; this.a4={l:new DL(R(2656)+2),d:R(2656)};
    this.lp=0; this.dm1=0; this.dm2=0; this.endL=0; this.endR=0; this.ph=0; this.ph2=0.25;
    this.T={L:[R(266),R(2974),R(1913),R(1996),R(1990),R(187),R(1066)], Rr:[R(353),R(3627),R(1228),R(2673),R(2111),R(335),R(121)]};
    this.set(2,8000,1);
  }
  set(sec, hf, mod){
    // full tank loop ~0.725 s with four decay multiplies per loop -> RT60 = sec
    var dec=Math.pow(0.001, 0.7254/(4*Math.max(0.1,sec)));
    this.decay=Math.min(0.985,dec); this.dd2=Math.min(0.5,Math.max(0.25,this.decay+0.15));
    this.damp=Math.exp(-TAU2*Math.min(hf,this.sr*0.45)/this.sr); // one-pole lowpass in the tank
    this.modDepth=mod==null?1:mod;
    // keep wet energy roughly independent of decay time
    this.gain=0.38/Math.pow(Math.max(0.15,sec),0.3);
    this.r1=TAU2*0.53/this.sr; this.r2=TAU2*0.71/this.sr;
  }
  ap(o,x,g){ var z=o.l.tap(o.d), w=x-g*z; o.l.push(w); return z+g*w; }
  apM(o,x,g,off){ var z=o.l.tapF(o.d+off), w=x-g*z; o.l.push(w); return z+g*w; }
  process(iL,iR,oL,oR,n){
    var T=this.T, dc=this.decay, dm=this.damp, ex=this.exc*this.modDepth, g=this.gain;
    for(var i=0;i<n;i++){
      var x=(iL[i]+(iR?iR[i]:iL[i]))*0.5;
      var p=this.pre.tap(this.preD); this.pre.push(x);
      this.lp+=0.9995*(p-this.lp);
      var d=this.lp;
      for(var k=0;k<4;k++) d=this.ap(this.id[k],d,this.idg[k]);
      this.ph+=this.r1; if(this.ph>TAU2)this.ph-=TAU2; this.ph2+=this.r2; if(this.ph2>TAU2)this.ph2-=TAU2;
      var o1=ex*(1+Math.sin(this.ph)), o2=ex*(1+Math.cos(this.ph2));
      // left half of tank
      var a=this.apM(this.ma1,d+dc*this.endR,-0.7,o1);
      var b=this.d1.l.tap(this.d1.d); this.d1.l.push(a);
      this.dm1=b*(1-dm)+this.dm1*dm;
      var c=this.ap(this.a2,this.dm1*dc,this.dd2);
      var eL=this.d2.l.tap(this.d2.d); this.d2.l.push(c);
      // right half of tank
      var a2=this.apM(this.ma2,d+dc*this.endL,-0.7,o2);
      var b2=this.d3.l.tap(this.d3.d); this.d3.l.push(a2);
      this.dm2=b2*(1-dm)+this.dm2*dm;
      var c2=this.ap(this.a4,this.dm2*dc,this.dd2);
      var eR=this.d4.l.tap(this.d4.d); this.d4.l.push(c2);
      this.endL=eL; this.endR=eR;
      var L=T.L, Rr=T.Rr;
      oL[i]=g*(this.d3.l.tap(L[0])+this.d3.l.tap(L[1])-this.a4.l.tap(L[2])+this.d4.l.tap(L[3])-this.d1.l.tap(L[4])-this.a2.l.tap(L[5])-this.d2.l.tap(L[6]));
      oR[i]=g*(this.d1.l.tap(Rr[0])+this.d1.l.tap(Rr[1])-this.a2.l.tap(Rr[2])+this.d2.l.tap(Rr[3])-this.d3.l.tap(Rr[4])-this.a4.l.tap(Rr[5])-this.d4.l.tap(Rr[6]));
    }
  }
}

class P extends AudioWorkletProcessor{constructor(){super();this.c=new DrumCore(sampleRate);this.port.onmessage=e=>this.c.msg(e.data);}process(i,o){var n=o[0][0].length;this.c.render([o[0][0],o[0][1],o[1][0],o[1][1],o[2][0],o[2][1]],n,currentFrame);return true;}}
registerProcessor('cr78',P);
class PP extends AudioWorkletProcessor{constructor(){super();this.p=new Plate(sampleRate);this.z=new Float32Array(128);this.port.onmessage=e=>this.p.set(e.data.sec,e.data.hf,1);}process(i,o){var a=i[0],out=o[0],n=out[0].length;if(this.z.length<n)this.z=new Float32Array(n);var l=(a&&a[0])||this.z,r=(a&&a[1])||l;this.p.process(l,r,out[0],out[1],n);return true;}}
registerProcessor('plate',PP);
