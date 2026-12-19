const test = require("node:test");
const assert = require("node:assert/strict");
const {create,plan} = require("../web/comic.js");
const sizes={"3:4":[1800,2400],"9:16":[1440,2560],"2:3":[1800,2700],A4:[2480,3508]};
function shots(pattern){
  return [...pattern].map((kind,i)=>({
    code:"shot-"+i, version:"v1", w:kind==="H"?3:2,h:kind==="H"?2:3,
    form:kind==="L"?"Layout":"Caption", items:[]
  }));
}

test("balanced layouts preserve order and isolate existing multi-panel art",()=>{
  for(const [pattern,expected] of Object.entries({HH:[0],HVV:[2],VVH:[3],VVVV:[4],HHV:[0,6],HHLHH:[0,6,0]})){
    const source=shots(pattern),pages=plan(source,sizes,{},"normal");
    assert.deepEqual(pages.map(p=>p.t),expected);
    assert.deepEqual(pages.flatMap(p=>p.cells.map(c=>c.code)),source.map(s=>s.code));
  }
});

test("all template cells fit every supported paper size",()=>{
  for(const size of Object.keys(sizes)){
    for(let i=0;i<8;i++){
      const page=create(i,[],sizes,{size});
      for(const {rect:[x,y,w,h]} of page.cells){
        assert.ok(x>=0&&y>=0&&w>0&&h>0&&x+w<=1&&y+h<=1);
      }
    }
  }
});
