import {createCipheriv,createDecipheriv,createHash,randomBytes,timingSafeEqual} from 'node:crypto'

export function sha256Hex(value:string):string{
 return createHash('sha256').update(value,'utf8').digest('hex')
}

export function parseTokenKey(raw:string|undefined):Buffer{
 if(!raw||!raw.trim()){
  throw new Error('GMAIL_TOKEN_KEY is required for encrypted Gmail token storage')
 }
 const trimmed=raw.trim()
 if(/^[0-9a-fA-F]{64}$/.test(trimmed)){
  return Buffer.from(trimmed,'hex')
 }
 const decoded=Buffer.from(trimmed,'base64')
 if(decoded.length===32) return decoded
 throw new Error('GMAIL_TOKEN_KEY must be a 32-byte key encoded as 64 hex chars or base64')
}

export function encryptSecret(plaintext:string,key:Buffer):string{
 const iv=randomBytes(12)
 const cipher=createCipheriv('aes-256-gcm',key,iv)
 const ciphertext=Buffer.concat([cipher.update(plaintext,'utf8'),cipher.final()])
 const tag=cipher.getAuthTag()
 return ['v1',iv.toString('base64url'),tag.toString('base64url'),ciphertext.toString('base64url')].join('.')
}

export function decryptSecret(envelope:string,key:Buffer):string{
 const parts=envelope.split('.')
 if(parts.length!==4||parts[0]!=='v1'){
  throw new Error('Invalid encrypted token envelope')
 }
 const iv=Buffer.from(parts[1],'base64url')
 const tag=Buffer.from(parts[2],'base64url')
 const ciphertext=Buffer.from(parts[3],'base64url')
 if(iv.length!==12||tag.length!==16){
  throw new Error('Invalid encrypted token envelope')
 }
 const decipher=createDecipheriv('aes-256-gcm',key,iv)
 decipher.setAuthTag(tag)
 const plaintext=Buffer.concat([decipher.update(ciphertext),decipher.final()])
 return plaintext.toString('utf8')
}

export function safeEqualHex(a:string,b:string):boolean{
 if(a.length!==b.length||!/^[0-9a-f]+$/i.test(a)||!/^[0-9a-f]+$/i.test(b)) return false
 return timingSafeEqual(Buffer.from(a,'hex'),Buffer.from(b,'hex'))
}

export function randomToken(bytes=32):string{
 return randomBytes(bytes).toString('base64url')
}

export function pkceChallenge(verifier:string):string{
 return createHash('sha256').update(verifier,'ascii').digest('base64url')
}

export function maskEmail(email:string):string{
 const normalized=email.trim().toLowerCase()
 const at=normalized.indexOf('@')
 if(at<=0) return '***'
 const local=normalized.slice(0,at)
 const domain=normalized.slice(at+1)
 const prefix=local.length<=2?local[0]:local.slice(0,2)
 return `${prefix}***@${domain}`
}
