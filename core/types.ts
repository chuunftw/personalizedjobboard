export type Job = {
 id:string; title:string; company:string; url:string; source:string; location:string;
 description?:string; mode?:string; pay?:number; currency?:string; period?:string; term?:string;
 level?:string; employment?:string; posted?:string; closed?:boolean; questions?:string[]; coverRequired?:boolean;
 score?:number; reasons?:string[]
}
export type Filters = {query?:string; families?:string[]; levels?:string[]; employment?:string[]; modes?:string[]; locations?:string[]; region?:string; minPay?:number; exclusivePay?:boolean; strict?:boolean; currency?:string; period?:string; allowUnknown?:boolean; term?:string; blocked?:string[]; minScore?:number; maxDays?:number}
export type Settings = {filters:Filters; feeds:string[]; intervalMinutes:number; paused:boolean; live:boolean; autoApply:boolean; dailyCap:number; provider:'mock'|'gemini'|'openai'; monthlyUSD:number; cover:boolean; cv:boolean; label:string; lookbackDays:number}
export type Fact = {id:string; text:string; source:string; verified:boolean; conflict?:string}
export type Profile = {facts:Fact[]; answers:Record<string,string>; files:{id:string;name:string;preview:string;error?:string}[]}
export type Packet = {id:string; jobId:string; text:string; factIds:string[]; answers:Record<string,string>; files:{name:string;url:string}[]; warnings:string[]}
export type Application = {id:string; job:Job; status:string; outcome?:string; updated:string; packet?:Packet; receipt?:string; events:{at:string;text:string;emailUrl?:string}[]}
export type Attention = {id:string; title:string; detail:string; action:string; due?:string; url?:string; applicationId?:string; options?:string[]}
export type Alert = {id:string;subject:string;from:string;body:string;date:string;threadId?:string}
export type Model = (task:'search'|'rank'|'draft'|'classify',input:unknown)=>Promise<unknown>
export const defaults:Settings={filters:{},feeds:[],intervalMinutes:60,paused:false,live:false,autoApply:false,dailyCap:5,provider:'mock',monthlyUSD:0,cover:false,cv:false,label:'',lookbackDays:7}
