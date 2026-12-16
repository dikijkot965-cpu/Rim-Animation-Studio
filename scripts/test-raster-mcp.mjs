import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
test('MCP raster cel lifecycle, pixel edit, readback and pixel diff', async t => {
 const root=await mkdtemp(join(tmpdir(),'rim-raster-mcp-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const project={format:'rimanim',schemaVersion:1,id:'raster-mcp-project',name:'Raster MCP',createdAt:'2026-12-16T00:00:00.000Z',updatedAt:'2026-12-16T00:00:00.000Z',settings:{width:16,height:16,fps:24},characters:[],scenes:[{id:'scene-1',name:'Scene',durationFrames:3,background:'#000000',layers:[{id:'layer-1',name:'Ink',visible:true,locked:false,opacity:1,objects:[]}],characters:[]}]};
 const script=resolve('services/mcp-server/server.mjs');
 const call=(id,name,args={})=>{const child=spawnSync(process.execPath,[script],{input:JSON.stringify({jsonrpc:'2.0',id,method:'tools/call',params:{name,arguments:args}})+'\n',encoding:'utf8',timeout:15000,env:{...process.env,RIM_PROJECT_DIR:root,RIM_MCP_TRANSPORT:'stdio'}});assert.equal(child.status,0,child.stderr);const response=JSON.parse(child.stdout.trim());assert.equal(response.result?.isError,false,response.result?.content?.[0]?.text??'MCP call failed');const textBlock=response.result.content.find(item=>item.type==='text');const value=textBlock?JSON.parse(textBlock.text):{};value._hasImage=response.result.content.some(item=>item.type==='image');return value;};
 const reject=(id,name,args)=>{const child=spawnSync(process.execPath,[script],{input:JSON.stringify({jsonrpc:'2.0',id,method:'tools/call',params:{name,arguments:args}})+'
',encoding:'utf8',timeout:15000,env:{...process.env,RIM_PROJECT_DIR:root,RIM_MCP_TRANSPORT:'stdio'}});assert.equal(child.status,0,child.stderr);const response=JSON.parse(child.stdout.trim());assert.equal(response.result?.isError,true,'MCP mutation should reject invalid/stale raster operation');return response.result.content?.[0]?.text??'';};
 const created=call(1,'studio_write_project',{name:'raster-test.rimanim',content:JSON.stringify(project)});assert.ok(created.sha256);
 let read=call(2,'studio_read_project',{name:'raster-test.rimanim'});let sha=read.sha256;
 const cel=call(3,'studio_create_raster_cel',{name:'raster-test.rimanim',sceneId:'scene-1',layerId:'layer-1',expectedSha256:sha,frame:2,width:16,height:16});assert.equal(cel.cel.frame,2);assert.equal(cel.cel.rgbaBytes,1024);sha=cel.sha256;
 const brush=call(4,'studio_brush_raster_cel',{name:'raster-test.rimanim',sceneId:'scene-1',layerId:'layer-1',celId:cel.cel.id,expectedSha256:sha,points:[{x:4,y:4},{x:8,y:8}],size:3,color:[255,0,0,255]});sha=brush.sha256;
 reject(40,'studio_patch_raster_cel',{name:'raster-test.rimanim',sceneId:'scene-1',layerId:'layer-1',celId:cel.cel.id,expectedSha256:cel.sha256,x:0,y:0,width:1,height:1,data:'AP8A/w=='});\n const patched=call(41,'studio_patch_raster_cel',{name:'raster-test.rimanim',sceneId:'scene-1',layerId:'layer-1',celId:cel.cel.id,expectedSha256:sha,x:0,y:0,width:1,height:1,data:'AP8A/w=='});sha=patched.sha256;
 const filled=call(42,'studio_fill_raster_cel',{name:'raster-test.rimanim',sceneId:'scene-1',layerId:'layer-1',celId:cel.cel.id,expectedSha256:sha,x:15,y:15,color:[0,0,255,255]});sha=filled.sha256;
 const stored=call(5,'studio_read_raster_cel',{name:'raster-test.rimanim',sceneId:'scene-1',layerId:'layer-1',celId:cel.cel.id});assert.ok(Buffer.from(stored.data,'base64').some((v,i)=>i%4===0&&v===255));
 const frame=call(6,'studio_render_frame_readback',{name:'raster-test.rimanim',sceneId:'scene-1',frame:2});assert.equal(frame.width,16);assert.equal(frame.height,16);assert.equal(frame._hasImage,true,'frame readback is returned as native MCP image content');assert.ok(frame.rgbaSha256);
 const exact=call(7,'studio_pixel_diff',{width:16,height:16,expectedRgba:frame.rgbaBase64,actualRgba:frame.rgbaBase64});assert.equal(exact.exact,true);assert.equal(exact.mismatchPixels,0);
 const locked=call(9,'studio_update_layer',{name:'raster-test.rimanim',sceneId:'scene-1',layerId:'layer-1',expectedSha256:filled.sha256,patch:{locked:true}});\n reject(10,'studio_brush_raster_cel',{name:'raster-test.rimanim',sceneId:'scene-1',layerId:'layer-1',celId:cel.cel.id,expectedSha256:locked.sha256,points:[{x:1,y:1}],size:1,color:[255,255,255,255]});\n const unlocked=call(11,'studio_update_layer',{name:'raster-test.rimanim',sceneId:'scene-1',layerId:'layer-1',expectedSha256:locked.sha256,patch:{locked:false}});\n const deleted=call(8,'studio_delete_raster_cel',{name:'raster-test.rimanim',sceneId:'scene-1',layerId:'layer-1',celId:cel.cel.id,expectedSha256:unlocked.sha256});assert.equal(deleted.deletedCelId,cel.cel.id);
 const final=JSON.parse(await readFile(join(root,'raster-test.rimanim'),'utf8'));assert.equal(final.scenes[0].layers[0].rasterCels.length,0);
});
