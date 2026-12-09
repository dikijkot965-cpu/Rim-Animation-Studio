import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';

function safeObjectPath(path) {
  if (typeof path !== 'string' || path.length > 900 || path.startsWith('/') || path.includes('\\') || path.split('/').some(part=>!part || part==='.' || part==='..')) throw new TypeError('Invalid object storage path');
  return path;
}
function encodedPath(path) { return safeObjectPath(path).split('/').map(encodeURIComponent).join('/'); }

export function createSupabaseObjectStorage({ supabaseUrl, serviceRoleKey, bucket = 'rim-render-artifacts', fetchImpl = fetch }) {
  if (typeof supabaseUrl !== 'string' || !/^https:\/\//.test(supabaseUrl)) throw new TypeError('Supabase URL must use HTTPS');
  if (typeof serviceRoleKey !== 'string' || serviceRoleKey.length < 32) throw new TypeError('Supabase service role key is required');
  if (typeof bucket !== 'string' || !/^[a-z0-9][a-z0-9_-]{1,62}$/.test(bucket)) throw new TypeError('Invalid storage bucket');
  const base=supabaseUrl.replace(/\/$/,'');
  const headers=extra=>({apikey:serviceRoleKey,authorization:'Bearer '+serviceRoleKey,...extra});
  async function checked(url,init) {
    const response=await fetchImpl(url,{...init,headers:headers(init.headers??{})});
    if(!response.ok) throw new Error('Supabase artifact storage failed with HTTP '+response.status+': '+(await response.text().catch(()=>'')).slice(0,300));
    return response;
  }
  return {
    bucket,
    async downloadObject(path,{signal,maxBytes=12*1024*1024}={}) {
      if(!Number.isSafeInteger(maxBytes)||maxBytes<1) throw new TypeError('maxBytes must be a positive safe integer');
      const response=await checked(base+'/storage/v1/object/authenticated/'+encodeURIComponent(bucket)+'/'+encodedPath(path),{method:'GET',signal});
      const declared=Number(response.headers?.get?.('content-length')??0);
      if(declared>maxBytes) throw new Error('Stored frame exceeds the download byte limit');
      if(!response.body?.getReader) {
        const bytes=new Uint8Array(await response.arrayBuffer());
        if(bytes.byteLength>maxBytes) throw new Error('Stored frame exceeds the download byte limit');
        return bytes;
      }
      const reader=response.body.getReader(), chunks=[]; let total=0;
      try {
        while(true) {
          const {done,value}=await reader.read();
          if(done) break;
          total+=value.byteLength;
          if(total>maxBytes) { await reader.cancel(); throw new Error('Stored frame exceeds the download byte limit'); }
          chunks.push(value);
        }
      } finally { reader.releaseLock(); }
      const output=new Uint8Array(total); let offset=0;
      for(const chunk of chunks) { output.set(chunk,offset); offset+=chunk.byteLength; }
      return output;
    },
    async deleteObjects(paths,{signal,batchSize=1000}={}) {
      if(!Array.isArray(paths)||paths.length>10800||!Number.isInteger(batchSize)||batchSize<1||batchSize>1000) throw new TypeError('Storage deletion requires at most 10,800 paths and batches of 1..1,000');
      const safePaths=paths.map(safeObjectPath);
      let deleted=0;
      for(let offset=0;offset<safePaths.length;offset+=batchSize) {
        if(signal?.aborted) throw signal.reason??new Error('Storage cleanup cancelled');
        const batch=safePaths.slice(offset,offset+batchSize);
        await checked(base+'/storage/v1/object/'+encodeURIComponent(bucket),{method:'DELETE',headers:{'content-type':'application/json'},body:JSON.stringify({prefixes:batch}),signal});
        deleted+=batch.length;
      }
      return {deleted};
    },
    async uploadBytes(path,bytes,{contentType='application/octet-stream',signal}={}) {
      if(!(bytes instanceof Uint8Array)) throw new TypeError('Storage upload bytes must be Uint8Array');
      await checked(base+'/storage/v1/object/'+encodeURIComponent(bucket)+'/'+encodedPath(path),{method:'POST',headers:{'content-type':contentType,'x-upsert':'true'},body:bytes,signal});
      return {bucket,path,bytes:bytes.byteLength};
    },
    async uploadFile(path,filePath,{contentType='video/mp4',signal,maxBytes=2*1024*1024*1024,chunkBytes=6*1024*1024}={}) {
      const info=await stat(filePath);
      if(!info.isFile()||info.size<1||info.size>maxBytes) throw new Error('Output file is missing or exceeds the upload limit');
      const objectUrl=base+'/storage/v1/object/'+encodeURIComponent(bucket)+'/'+encodedPath(path);
      if(info.size<=6*1024*1024) {
        await checked(objectUrl,{method:'POST',headers:{'content-type':contentType,'content-length':String(info.size),'x-upsert':'true'},body:createReadStream(filePath),duplex:'half',signal});
      } else {
        if(!Number.isInteger(chunkBytes)||chunkBytes<1024*1024||chunkBytes>16*1024*1024) throw new TypeError('TUS chunkBytes must be 1..16 MiB');
        const metadata=[['bucketName',bucket],['objectName',safeObjectPath(path)],['contentType',contentType],['cacheControl','3600']]
          .map(([key,value])=>key+' '+Buffer.from(value).toString('base64')).join(',');
        const created=await checked(base+'/storage/v1/upload/resumable',{method:'POST',headers:{'Tus-Resumable':'1.0.0','Upload-Length':String(info.size),'Upload-Metadata':metadata,'x-upsert':'true'},signal});
        const location=created.headers?.get?.('location');
        if(!location) throw new Error('Supabase TUS endpoint did not return an upload location');
        const uploadUrl=new URL(location,base);
        if(uploadUrl.origin!==new URL(base).origin) throw new Error('Supabase TUS upload location changed origin');
        for(let offset=0;offset<info.size;) {
          if(signal?.aborted) throw signal.reason??new Error('Upload cancelled');
          const length=Math.min(chunkBytes,info.size-offset);
          const response=await checked(uploadUrl.href,{method:'PATCH',headers:{'Tus-Resumable':'1.0.0','Upload-Offset':String(offset),'Content-Type':'application/offset+octet-stream','Content-Length':String(length)},body:createReadStream(filePath,{start:offset,end:offset+length-1}),duplex:'half',signal});
          const next=Number(response.headers?.get?.('upload-offset'));
          if(next!==offset+length) throw new Error('Supabase TUS server returned an unexpected upload offset');
          offset=next;
        }
      }
      return {bucket,path,bytes:info.size};
    },
  };
}
