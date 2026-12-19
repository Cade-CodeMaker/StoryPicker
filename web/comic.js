/* Comic editor: geometry is stored in fractions of a page, bubbles in fractions of a cell. */
const Comic = (() => {
  const templates = [
    ["双横格", [1,1], [1,1]], ["三横格", [1,1,1], [1,1,1]],
    ["上宽下双", [1,2], [8,9]], ["上双下宽", [2,1], [9,8]],
    ["四宫格", [2,2], [1,1]], ["中间双格", [1,2,1], [2,1,2]],
    ["整页", [1], [1]], ["悬浮小窗", [1,1], [1,1]]
  ];
  const clamp = (v, a=0, b=1) => Math.min(b, Math.max(a, v));
  const count = t => templates[t][1].reduce((a,b)=>a+b, 0);
  const position = ([x,y,w,h]) => `left:${x*100}%;top:${y*100}%;width:${w*100}%;height:${h*100}%`;
  const empty = (s={}) => ({code:s.code || "",version:s.version || "",x:.5,y:.5,zoom:1,
    fit:s.form === "Layout" ? "contain" : "cover", overrides:{}});
  function geometry(p, sizes) {
    const [w,h] = sizes[p.size], m=p.margin, g=p.gap;
    if (p.t === 7) return [[m/w,m/h,1-2*m/w,1-2*m/h],[p.insetX,p.insetY,.4,.28]];
    const cols=templates[p.t][1], total=p.weights.reduce((a,b)=>a+b,0);
    let y=m;
    return cols.flatMap((n,i)=>{
      const ch=(h-2*m-g*(cols.length-1))*p.weights[i]/total, cw=(w-2*m-g*(n-1))/n;
      const row=Array.from({length:n},(_,j)=>[(m+j*(cw+g))/w,y/h,cw/w,ch/h]);
      y+=ch+g;
      return row;
    });
  }
  function layout(p,sizes) {
    geometry(p,sizes).forEach((rect,i)=>p.cells[i].rect=rect);
    return p;
  }
  function create(t, shots, sizes, source={}) {
    return layout({t,size:source.size || "3:4",margin:source.margin ?? 48,gap:source.gap ?? 24,
      border:source.border ?? 5,dark:!!source.dark,fontSize:source.fontSize || 0,
      weights:[...templates[t][2]], insetX:.55,insetY:.05,
      cells:Array.from({length:count(t)},(_,i)=>empty(shots[i]))}, sizes);
  }
  // Minimize the total crop and page count over a contiguous run of shots.
  function plan(run,sizes,style,pace) {
    const best=[{cost:0,pages:[]}];
    for(let end=1;end<=run.length;end++){
      let winner;
      for(let t=0;t<7;t++){
        const n=count(t), start=end-n;
        if(start<0 || (pace==="slow" && n>2)) continue;
        const group=run.slice(start,end);
        if(n>1 && group.some(s=>s.form==="Layout")) continue;
        const p=create(t,group,sizes,style), [w,h]=sizes[p.size];
        let cost=best[start].cost+({slow:.35,normal:.64,fast:1.45})[pace];
        group.forEach((s,i)=>{
          const [,,cw,ch]=p.cells[i].rect;
          const ratio=(cw*w/(ch*h))/(s.w/s.h);
          const loss=1-Math.min(ratio,1/ratio);
          cost+=loss+(pace==="fast"?0:Math.max(0,loss-.26)*2)
            +Math.max(0,s.items.length-2)*.12*(1-cw*ch);
          if(loss>.38) p.cells[i].fit="contain";
        });
        if(!winner || cost<winner.cost) winner={cost,pages:[...best[start].pages,p]};
      }
      best.push(winner);
    }
    return best.at(-1).pages;
  }

  let active;
  async function open(view,base,initial=0) {
    if (active?.root.isConnected && active.base===base) return;
    view.innerHTML='<div id="comic">正在读取定稿…</div>';
    const root=view.firstChild;
    active={base,root};
    try {
      const data=await api(base+"/comic");
      if(root.isConnected) active=editor(root,base,data,initial);
    } catch(e){ root.textContent=e.message; }
  }
  async function flush(){
    return active?.save ? active.save() : true;
  }

  function editor(root,base,data,initial){
    const {sizes,shots,fonts}=data, byCode=new Map(shots.map(s=>[s.code,s]));
    const url=base+"/comic", q=sel=>root.querySelector(sel);
    let pages=data.pages, index=clamp(initial,0,Math.max(0,pages.length-1)), selected=0, line=0;
    let revision=data.revision, pending=null, dirty=false, error="", preview=null, seq=0;
    let filter="", poolAll=false, zoom=1, text=true, history=[], redo=[];
    const page=()=>pages[index], cell=()=>page()?.cells[selected];
    const used=()=>new Map(pages.flatMap((p,i)=>p.cells.map(c=>[c.code,i])));
    const status=()=>{if(q(".cm-state")) q(".cm-state").textContent=error || (dirty || pending ? "保存中…" : "已保存");};
    async function save(){
      if(pending) return pending;
      if(!dirty) return true;
      pending=(async()=>{
        try{
          while(dirty){
            dirty=false;
            const result=await post(url+"/save",{revision,pages});
            revision=result.revision;
            error="";
          }
          return true;
        }catch(e){dirty=true;error=e.message;toast(error,"err");return false;}
        finally{pending=null;status();}
      })();
      return pending;
    }
    function snapshot(){return structuredClone({pages,index,selected});}
    function commit(fn,unlock=true){
      history.push(snapshot());
      if(history.length>50) history.shift();
      redo=[];
      if(unlock && page()) page().final=false;
      fn();
      dirty=true;
      render();
      save();
    }
    function restore(from,to){
      if(!from.length) return;
      to.push(snapshot());
      ({pages,index,selected}=from.pop());
      dirty=true;line=0;render();save();
    }
    function update(fn){
      if(!page() || page().final) return;
      commit(()=>{fn(page(),cell()); layout(page(),sizes);});
    }
    function button(key,label,off=false,cls=""){
      return `<button type="button" class="btn tiny ${cls}" data-cm="${key}" ${off?"disabled":""}>${label}</button>`;
    }
    const select=(key,values,value)=>`<select data-field="${key}">${values.map(([k,v])=>
      `<option value="${esc(k)}" ${String(k)===String(value)?"selected":""}>${esc(v)}</option>`).join("")}</select>`;
    const num=(key,label,v,min,max,step=1)=>`<label>${label}<input type="number" data-field="${key}" value="${Number(v.toFixed(3))}" min="${min}" max="${max}" step="${step}"></label>`;
    const thumb=s=>base+"/thumb/"+enc(s.file);
    function mini(p){
      return `<span class="cm-mini" style="aspect-ratio:${sizes[p.size].join("/")}">${p.cells.map(c=>{
        const s=byCode.get(c.code);
        return `<i style="${position(c.rect)}">${s?.file?`<img loading="lazy" src="${thumb(s)}" style="object-fit:${c.fit};object-position:${100*c.x}% ${100*c.y}%;transform:scale(${c.zoom});transform-origin:${100*c.x}% ${100*c.y}%">`:""}</i>`;
      }).join("")}</span>`;
    }
    function pool(){
      const placed=used(), available=shots.filter(s=>s.file&&!placed.has(s.code));
      const list=(poolAll?shots:available).filter(s=>!filter||s.act===filter);
      return `<div class="cm-row">${button("pool","待排版 "+available.length,false,!poolAll?"primary":"")}${button("all","全部镜头",false,poolAll?"primary":"")}
        ${select("filter",[["","所有幕"],...S.state.acts.map((a,i)=>[a.id,`第 ${i+1} 幕 · ${a.title}`])],filter)}
        <small>点击填入选中格，或拖到画布</small></div>
        <div class="cm-strip">${list.map(s=>`<button data-shot="${esc(s.code)}" draggable="${!!s.file}" title="${esc(s.title)}">
        ${s.file?`<img draggable="false" src="${thumb(s)}" loading="lazy">`:"去定稿"}
        <span>${esc(s.label)} ${placed.has(s.code)?"· 页 "+(placed.get(s.code)+1):esc(s.title)}</span></button>`).join("")||"<small>当前范围没有待排版镜头</small>"}</div>`;
    }
    function properties(p){
      if(!p) return "<h3>制作漫画页</h3><p>选择已定稿的镜头，或用自动分页生成草稿。未定稿处会断页，每幕独立排版。</p>";
      const c=cell(), s=byCode.get(c.code);
      return `<fieldset ${p.final?"disabled":""}><h3>页面模板</h3><div class="cm-templates">${templates.map(([name],t)=>{
        const sample=create(t,[],sizes,p);
        sample.cells.forEach((a,i)=>a.code=p.cells[i]?.code||"");
        return `<button data-cm="tpl-${t}" class="${p.t===t?"chosen":""}">${mini(sample)}${name}</button>`;
      }).join("")}</div>
      <label>画布 ${select("size",Object.keys(sizes).map(k=>[k,k+" · "+sizes[k].join("×")]),p.size)}</label>
      ${num("margin","页边距",p.margin,0,180)}${num("gap","格间距",p.gap,0,100)}${num("border","边框",p.border,0,24)}
      ${num("fontSize","统一字号 · 0 继承",p.fontSize,0,160)}
      <label>底色 ${select("dark",[[0,"白色"],[1,"黑色"]],+p.dark)}</label>
      ${button("styleAll","应用页面样式到其他草稿",pages.length<2)}
      ${p.t===7?num("insetX","小窗 X",p.insetX,0,.6,.01)+num("insetY","小窗 Y",p.insetY,0,.72,.01):
        p.weights.length>1?p.weights.map((v,i)=>num("row"+i,"第 "+(i+1)+" 行权重",v,.5,10,.01)).join(""):""}
      <h3>第 ${selected+1} 格 · ${esc(s?.label||"空白")}</h3>
      ${s?.file?`<p>${esc(s.title)} · ${s.w} × ${s.h}</p>
      <label>构图 ${select("fit",[["cover","铺满裁剪"],["contain","完整显示"]],c.fit)}</label>
      ${num("zoom","缩放",c.zoom,1,4,.05)}${num("x","水平位置",c.x,0,1,.01)}${num("y","垂直位置",c.y,0,1,.01)}
      <div class="cm-row">${button("reset","重置构图")}${button("dialogue","编辑镜头对白")}</div>`:"请从下方填入已定稿的图片"}
      ${c.code?button("clear","移出此格"):""}
      <div class="cm-bubbles"></div></fieldset>`;
    }
    function bubbleControls(){
      const items=preview?.bubbles[selected]||[], box=q(".cm-bubbles");
      if(!box) return;
      if(!items.length){box.innerHTML="";return;}
      line=clamp(line,0,items.length-1);
      const a=items[line], b=a.box;
      box.innerHTML=`<h3>页面对白</h3>${select("line",items.map((it,i)=>[i,(i+1)+" · "+it.text]),line)}
      <p>${esc(a.text)}</p>${select("fontId",fonts.map(f=>[f.id,f.label]),a.fontId)}
      ${num("fontSizePx","字号",a.fontSizePx,8,512)}
      ${select("style",[["rounded","气泡"],["text-only","纯文字"]],a.style)}
      ${num("bw","宽度 %",b.w*100,2,100,1)}${num("bh","高度 %",b.h*100,2,100,1)}
      ${a.tail?num("tx","尾巴 X",a.tail.x,0,1,.01)+num("ty","尾巴 Y",a.tail.y,0,1,.01):""}
      ${button("tail",a.tail?"移除尾巴":"添加尾巴",a.style!=="rounded")}${button("inherit","恢复继承")}`;
    }

    function targets(){
      q(".cm-layer").innerHTML=page().cells.map((c,i)=>`<div class="cm-cell ${i===selected?"chosen":""}" data-cell="${i}" style="${position(c.rect)}">
        <b>${i+1} · ${esc(byCode.get(c.code)?.label||"拖入镜头")}</b>
        ${text?(preview?.bubbles[i]||[]).map(({box:b},j)=>`<span data-line="${j}" style="${position([b.x,b.y,b.w,b.h])}" class="${i===selected&&line===j?"chosen":""}"></span>`).join(""):""}
        </div>`).join("");
      const p=page();
      if(!p.final && p.t!==7){
        let first=0;
        templates[p.t][1].slice(0,-1).forEach((cols,i)=>{
          const [,y,,h]=p.cells[first].rect;
          first+=cols;
          const center=(y+h+p.cells[first].rect[1])/2;
          q(".cm-layer").insertAdjacentHTML("beforeend",
            `<div class="cm-split" title="拖动调整行高" data-split="${i}" style="top:${center*100}%"></div>`);
        });
      }
      bubbleControls();
    }
    function render(){
      const oldScroll=[".cm-pages",".cm-props",".cm-strip"].map(s=>[q(s)?.scrollTop||0,q(s)?.scrollLeft||0]);
      const p=page(), ready=shots.some(s=>s.file), token=++seq;
      preview=null;
      const [w,h]=sizes[p?.size||"3:4"];
      root.innerHTML=`<div class="cm-tools cm-row">
        ${button("new","＋ 新建页",!ready)}${button("auto","自动分页",!ready,"primary")}
        ${button("undo","撤销",!history.length)}${button("redo","重做",!redo.length)}
        <span class="cm-state"></span><span class="spacer"></span>
        ${button("read","阅读预览",!p)}${button("export","导出漫画",!p)}${button("folder","导出目录")}
        </div>
        <div class="cm-pages"><h3>页面 · ${pages.filter(p=>p.final).length} / ${pages.length} 定稿</h3>
        ${pages.map((a,i)=>`<button class="${index===i?"chosen":""}" data-cm="page-${i}" draggable="true" data-page="${i}">${mini(a)}
        ${i+1} · ${a.final?"已定稿":a.review?"待检查":"草稿"}</button>`).join("")}
        </div>
        <div class="cm-center">${p?`<div class="cm-row">
          ${button("prev","‹",!index)}第 ${index+1} / ${pages.length} 页${button("next","›",index===pages.length-1)}
          ${button("minus","−")}${button("scale",Math.round(zoom*100)+"%")}${button("plus","＋")}
          ${button("text",text?"隐藏对白":"显示对白")}${button("copy","复制页")}${button("delete","删页",p.final)}
          ${button("lock",p.final?"解锁编辑":"本页定稿",!p.final,"primary")}</div>
          <div class="cm-stage"><div class="cm-paper" style="aspect-ratio:${w}/${h};width:min(${zoom*96}%, ${zoom*96*w/h}cqh)">
            <img alt=""><div class="cm-layer"></div></div></div>
          <div class="cm-check">正在合成…</div>`:
          `<div class="cm-intro"><h2>${ready?"开始排版":"先为镜头选定图片"}</h2><p>共 ${shots.length} 镜 · ${shots.filter(s=>s.file).length} 镜已定稿</p>
          ${ready?button("auto","自动生成草稿",false,"primary"):button("shots","返回按镜头选图",false,"primary")}</div>`}</div>
        <div class="cm-props">${properties(p)}</div><div class="cm-pool">${pool()}</div>`;
      status();
      [".cm-pages",".cm-props",".cm-strip"].forEach((s,i)=>q(s).scrollTo(oldScroll[i][1],oldScroll[i][0]));
      q(".cm-pages .chosen")?.scrollIntoView({block:"nearest"});
      if(!p) return;
      targets();
      post(url+"/preview",{page:p,text}).then(result=>{
        if(token!==seq) return;
        preview=result;
        q(".cm-paper img").src="data:image/jpeg;base64,"+result.image;
        targets();
        q(".cm-props").scrollTop=oldScroll[1][0];
        q('[data-cm="lock"]').disabled=!p.final && (!!result.issues.length || !text);
        const messages=[...(p.review?["素材有变化，请复核"]:[]),...result.issues,...result.warnings];
        q(".cm-check").textContent=messages.join(" · ") || (p.final?"本页已定稿":text?"拖动画面调整裁剪 · 拖动气泡调整位置":"显示对白后可定稿");
      }).catch(e=>{if(token===seq) q(".cm-check").textContent=e.message;});
    }
    function go(i){index=i;selected=line=0;render();}
    function fill(code,i){
      const s=byCode.get(code);
      if(!s?.file){S.selectedCode=code;setTab("shots");return;}
      const placed=used().get(code);
      if(placed!=null){go(placed);return;}
      if(!page()){commit(()=>pages.push(create(s.w>s.h?0:6,[s],sizes)),false);return;}
      if(page().final){toast("请先解锁页面或新建一页");return;}
      if(page().cells[i].code && !confirm("替换此格？原镜头将回到待排版列表。")) return;
      update(p=>{
        p.cells[i]=empty(s);
        const next=p.cells.findIndex(c=>!c.code);
        selected=next<0?i:next;line=0;
      });
    }
    function dialog(html){
      const d=document.createElement("dialog");
      d.className="cm-dialog";
      d.innerHTML=html;
      root.append(d);d.showModal();d.onclose=()=>d.remove();
      d.querySelector('[data-cm="close"]').onclick=()=>d.close();
      return d;
    }
    function auto(){
      const d=dialog(`<h2>自动分页</h2><p>仅追加未排版的定稿镜头。遇到未定稿、已使用镜头或换幕时断页。</p>
        ${select("range",[["","整个故事"],...S.state.acts.map(a=>[a.id,a.title])],filter)}
        ${select("pace",[["slow","舒展"],["normal","均衡"],["fast","紧凑"]],"normal")}
        ${select("paper",Object.keys(sizes).map(k=>[k,k]),page()?.size||"3:4")}
        <div class="cm-plan"></div>${button("close","取消")}${button("apply","追加页面",false,"primary")}`);
      let draft;
      function generate(){
        const placed=used(), range=d.querySelector("select").value;
        draft=[];let run=[];
        function finish(){
          draft.push(...plan(run,sizes,{...page(),size:d.querySelector('[data-field="paper"]').value},d.querySelector('[data-field="pace"]').value));
          run=[];
        }
        for(const s of shots){
          if(run.length && run[0].act!==s.act) finish();
          if(!s.file || placed.has(s.code) || (range && s.act!==range)){finish();continue;}
          run.push(s);
        }
        finish();
        d.querySelector(".cm-plan").innerHTML=draft.map(p=>`<div>${mini(p)}${p.cells.map(c=>byCode.get(c.code).label).join(" · ")}</div>`).join("")||"当前范围没有可追加的镜头";
        d.querySelector('[data-cm="apply"]').disabled=!draft.length;
      }
      d.onchange=e=>{e.stopPropagation();generate();};
      d.querySelector('[data-cm="apply"]').onclick=()=>{d.close();commit(()=>{index=pages.length;pages.push(...draft);selected=line=0;},false);};
      generate();
    }
    function reader(){
      const d=dialog(`<div class="cm-row">${button("back","上一页")}${button("forward","下一页")}
        ${select("mode",[[1,"单页"],[2,"双页"],[0,"连续"]],1)}
        ${button("toggle","开关对白")}${button("close","退出预览")}</div><section></section>`);
      d.classList.add("cm-reader");
      let pos=index, show=true, mode=1, generation=0;
      const section=d.querySelector("section");
      async function showPages(){
        const token=++generation;
        section.replaceChildren();section.className=mode?"":"continuous";
        for(let i=mode?pos:0;i<(mode?Math.min(pages.length,pos+mode):pages.length);i++){
          if(!d.open || token!==generation) return;
          const figure=document.createElement("figure");
          figure.textContent="正在合成第 "+(i+1)+" 页…";section.append(figure);
          figure.onclick=()=>{d.close();go(i);};
          try{
            const r=await post(url+"/preview",{page:pages[i],text:show});
            figure.innerHTML=`<img src="data:image/jpeg;base64,${r.image}"><figcaption>${i+1} / ${pages.length}　${esc(r.issues.join(" · "))}</figcaption>`;
          }catch(e){figure.textContent=e.message;}
        }
      }
      const turn=delta=>{
        if(!mode){section.scrollBy({top:delta*section.clientHeight,behavior:"smooth"});return;}
        pos=clamp(pos+delta*mode,0,pages.length-1);showPages();
      };
      d.querySelector("select").onchange=e=>{e.stopPropagation();mode=+e.target.value;showPages();};
      d.querySelector('[data-cm="toggle"]').onclick=()=>{show=!show;showPages();};
      d.querySelector('[data-cm="back"]').onclick=()=>turn(-1);
      d.querySelector('[data-cm="forward"]').onclick=()=>turn(1);
      d.onkeydown=e=>{if(e.key==="ArrowLeft")turn(-1);if(e.key==="ArrowRight")turn(1);};
      showPages();
    }
    function exportBook(){
      const codes=pages.flatMap(p=>p.cells.map(c=>c.code));
      const order=codes.map(code=>shots.findIndex(s=>s.code===code));
      const issues=pages.flatMap((p,i)=>p.final?[]:[i+1]);
      const d=dialog(`<h2>导出漫画 · ${pages.length} 页</h2>
        <p>本次只导出已编排页面。故事中还有 ${shots.length-new Set(codes.filter(Boolean)).size} 镜未排入。</p>
        ${order.some((v,i)=>i&&v<=order[i-1])?"<p>注意，页面阅读顺序与故事不同。</p>":""}
        ${issues.length?`<p>请先定稿第 ${issues.join("、")} 页。</p>`:""}
        ${select("format",[...["png","jpg","pdf","cbz"].map(k=>[k,k.toUpperCase()]),["strip","条漫 PNG · 1536 宽，每 16000 像素内分页"]],"png")}
        <label><input type="checkbox" checked>包含对白</label><p class="cm-report"></p>
        ${button("close","关闭")}${button("run","导出",!!issues.length,"primary")}`);
      d.querySelector('[data-cm="run"]').onclick=async e=>{
        const btn=e.currentTarget, report=d.querySelector(".cm-report");
        btn.disabled=true;report.textContent="导出中…";
        try{
          if(!await save()) throw Error(error);
          const r=await post(url+"/export",{revision,format:d.querySelector("select").value,text:d.querySelector("input").checked});
          report.textContent="已导出 "+r.count+" 页至 "+r.path;
        }catch(e){report.textContent=e.message;}
        finally{btn.disabled=false;}
      };
    }

    function override(values){
      const a=preview?.bubbles[selected]?.[line];
      if(a) update((p,c)=>{c.overrides[a.id]={...c.overrides[a.id],...values};});
    }
    root.onchange=e=>{
      const k=e.target.dataset.field;
      if(!k || e.target.closest("dialog"))return;
      const input=e.target;
      const v=input.type==="number"?clamp(Number(input.value),+input.min,+input.max):input.value;
      if(k==="filter"){filter=v;render();return;}
      if(k==="line"){line=+v;targets();return;}
      const a=preview?.bubbles[selected]?.[line];
      if(["fontId","style","fontSizePx"].includes(k)) return override({[k]:k==="fontSizePx"?Math.round(v):v});
      if(k==="bw"||k==="bh"){
        const b={...a.box,[k[1]]:v/100};
        b.x=clamp(b.x,0,1-b.w);b.y=clamp(b.y,0,1-b.h);
        return override({box:b});
      }
      if(k==="tx"||k==="ty") return override({tail:{...a.tail,[k[1]]:v}});
      update((p,c)=>{
        if(k.startsWith("row")) p.weights[+k.slice(3)]=v;
        else if(["fit","x","y","zoom"].includes(k)) c[k]=v;
        else if(k==="dark") p.dark=!!+v;
        else if(k==="fontSize") p.fontSize=v?Math.max(8,Math.round(v)):0;
        else p[k]=["border","margin","gap"].includes(k)?Math.round(v):v;
      });
    };
    root.onclick=async e=>{
      if(e.target.closest("dialog")) return;
      const el=e.target.closest("button");
      if(!el) return;
      if(el.dataset.shot) return fill(el.dataset.shot,selected);
      const key=el.dataset.cm||"", p=page();
      try{
        if(key.startsWith("page-")) return go(+key.slice(5));
        if(key.startsWith("tpl-")){
          const t=+key.slice(4);
          if(p.cells.slice(count(t)).some(c=>c.code)&&!confirm("多出的镜头将回到待排版列表，继续吗？"))return;
          update(p=>{
            const next=create(t,[],sizes,p);
            next.cells=next.cells.map((c,i)=>p.cells[i]||c);
            Object.assign(p,next);selected=line=0;
          });
          return;
        }
        switch(key){
          case "new":commit(()=>{index=pages.length;pages.push(create(0,[],sizes,p));selected=line=0;},false);break;
          case "copy":commit(()=>{
            const copy=structuredClone(p);
            copy.final=false;
            pages.splice(++index,0,copy);
          },false);break;
          case "styleAll":
            if(confirm("同步画布、边距、格距、边框、字号和底色到所有草稿？已定稿页面保持不变。")){
              update(()=>{
                for(const other of pages) if(!other.final){
                  for(const k of ["size","margin","gap","border","fontSize","dark"])other[k]=p[k];
                  layout(other,sizes);
                }
              });
            }
            break;
          case "delete":if(confirm("删除本页并释放镜头？")) commit(()=>{pages.splice(index,1);index=Math.max(0,index-1);selected=line=0;});break;
          case "lock":commit(()=>{p.final=!p.final;p.review=false;},false);break;
          case "pool":case "all":poolAll=key==="all";render();break;
          case "shots":setTab("shots");break;
          case "prev":go(index-1);break;
          case "next":go(index+1);break;
          case "auto":auto();break;
          case "undo":restore(history,redo);break;
          case "redo":restore(redo,history);break;
          case "text":text=!text;render();break;
          case "plus":case "minus":case "scale":zoom=key==="scale"?1:clamp(zoom+(key==="plus"?.25:-.25),.5,3);render();break;
          case "clear":update(p=>p.cells[selected]=empty());break;
          case "reset":update((p,c)=>Object.assign(c,{x:.5,y:.5,zoom:1}));break;
          case "inherit":update((p,c)=>delete c.overrides[preview.bubbles[selected][line].id]);break;
          case "tail":override({tail:preview.bubbles[selected][line].tail?null:{x:.5,y:.5}});break;
          case "dialogue":{
            if(!await save())return;
            const code=cell().code;
            await openLetteringEditor(base,{code,onSave:()=>{
              if(root.isConnected){const view=root.parentElement;root.remove();open(view,base,index);}
            }},()=>root.isConnected);
            break;
          }
          case "read":reader();break;
          case "export":exportBook();break;
          case "folder":await post(url+"/reveal");break;
        }
      }catch(e){toast(e.message,"err");}
    };
    root.ondragstart=e=>{
      const el=e.target.closest("[data-shot],[data-page]");
      if(!el||el.draggable===false){e.preventDefault();return;}
      e.dataTransfer.setData(el.dataset.shot?"comic/shot":"comic/page",el.dataset.shot||el.dataset.page);
    };
    root.ondragover=e=>{if(e.target.closest("[data-cell],[data-page]"))e.preventDefault();};
    root.ondrop=e=>{
      e.preventDefault();
      const a=e.target.closest("[data-cell]"), b=e.target.closest("[data-page]");
      const id=e.dataTransfer.getData("comic/shot"), n=e.dataTransfer.getData("comic/page");
      if(a&&id&&byCode.has(id))fill(id,+a.dataset.cell);
      if(b&&n&&pages[+n])commit(()=>{
        index=+b.dataset.page;selected=line=0;
        pages.splice(index,0,...pages.splice(+n,1));
      },false);
    };
    root.onpointerdown=e=>{
      const divider=e.target.closest("[data-split]");
      if(divider){
        const i=+divider.dataset.split, p=page(), weights=p.weights;
        const total=weights.reduce((a,b)=>a+b,0), height=sizes[p.size][1];
        const available=q(".cm-paper").clientHeight*(height-2*p.margin-(weights.length-1)*p.gap)/height;
        const delta=ev=>clamp((ev.clientY-e.clientY)*total/available,
          Math.max(.5-weights[i],weights[i+1]-10),Math.min(10-weights[i],weights[i+1]-.5));
        divider.setPointerCapture(e.pointerId);
        divider.onpointermove=ev=>divider.style.transform=`translateY(${delta(ev)*available/total}px)`;
        divider.onpointercancel=()=>targets();
        divider.onpointerup=ev=>{
          const shift=delta(ev);
          update(()=>{
            weights[i]=+(weights[i]+shift).toFixed(3);
            weights[i+1]=+(weights[i+1]-shift).toFixed(3);
          });
        };
        return;
      }
      const target=e.target.closest("[data-cell]");
      if(!target||e.button!==0)return;
      const bubble=e.target.closest("[data-line]");
      selected=+target.dataset.cell;line=+(bubble?.dataset.line||0);
      const c=cell(), p=page(), s=byCode.get(c.code), rect=target.getBoundingClientRect();
      const a=bubble&&preview.bubbles[selected][line];
      const [w,h]=sizes[p.size];
      const sx=w*c.rect[2]/s?.w,sy=h*c.rect[3]/s?.h;
      const scale=(c.fit==="cover"?Math.max:Math.min)(sx,sy)*c.zoom;
      const offset=(v,delta,ratio)=>Math.abs(1-ratio)>.001?clamp(v+delta/(1-ratio)):v;
      target.setPointerCapture(e.pointerId);
      target.onpointermove=ev=>{
        if(p.final||!s?.file)return;
        const dx=ev.clientX-e.clientX,dy=ev.clientY-e.clientY;
        if(a){
          bubble.style.transform=`translate(${dx}px,${dy}px)`;
        }else if(Math.abs(dx)+Math.abs(dy)>2){
          const x=offset(c.x,dx/rect.width,scale/sx),y=offset(c.y,dy/rect.height,scale/sy);
          target.style.backgroundColor=p.dark?"black":"white";
          target.style.backgroundImage=`url("${thumb(s)}")`;
          target.style.backgroundRepeat="no-repeat";
          target.style.backgroundSize=`${100*scale/sx}% ${100*scale/sy}%`;
          target.style.backgroundPosition=`${100*x}% ${100*y}%`;
        }
      };
      target.onpointercancel=()=>targets();
      target.onpointerup=ev=>{
        target.onpointermove=null;
        const dx=(ev.clientX-e.clientX)/rect.width,dy=(ev.clientY-e.clientY)/rect.height;
        if(p.final||!s?.file||Math.abs(dx)+Math.abs(dy)<.005){
          q(".cm-props").innerHTML=properties(p);targets();return;
        }
        if(a){
          const b=a.box;
          override({box:{...b,x:clamp(b.x+dx,0,1-b.w),y:clamp(b.y+dy,0,1-b.h)}});
        }else update(()=>{
          c.x=offset(c.x,dx,scale/sx);
          c.y=offset(c.y,dy,scale/sy);
        });
      };
    };
    root.onkeydown=e=>{
      if(e.target.closest("input,select,dialog"))return;
      if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==="z"){
        e.preventDefault();if(e.shiftKey)restore(redo,history);else restore(history,redo);
      }
    };
    for(const p of pages)for(const c of p.cells){
      const s=byCode.get(c.code);
      if(s?.file&&c.version!==s.version){c.version=s.version;p.final=false;p.review=true;}
    }
    render();
    return {root,base,save,get dirty(){return dirty||!!pending;}};
  }
  if(typeof window!=="undefined")window.addEventListener("beforeunload",e=>{
    if(active?.dirty){e.preventDefault();e.returnValue="";}
  });
  return {open,flush,create,plan};
})();
if(typeof module!=="undefined")module.exports=Comic;
