import { bindCaptureDrop } from '../file-drop.js';
import './style.css';
import { createOverview } from './overview.js';
import { captureSummary, criticalAlert, eventWindow, describeFinding, excludedSignals, findingWindow, nearbyFindings, offsetText, placeFinding, placementText, sampleHeap, sampleMarks, scaleWindow, segmentReviews, spanText, stopsSummary } from './presentation.js';
import { describeOperation, extentOf, operationName, stopMs } from './safepoint.js';
import { formatGcTime } from './time.js';
import { analyzeSegments, MAX_GC_BYTES } from './parser.js';
import { createGcClient } from './client.js';
import { GC_EXAMPLES } from './examples.js';
import { decodeCaptureText } from '../capture-text.js';
import { bindHostInputs, bindSourceButton, createHostNavigation, syncSourceLinks, writeClipboard } from '../host/platform.js';

const $=id=>document.getElementById(id);
const client=createGcClient();
const examples=Object.fromEntries(GC_EXAMPLES.map(sample=>[sample.id,sample]));
let parsed=null,model=null,source=null,lines=[],selected=null,generation=0,page=0,controller=null;
let range=[0,1000],currentAnnotations=[],findingPage=0,segments=[],focus=null;
const findingTitle=f=>describeFinding(f).title;
const kindNames={pause:'Stop-the-world pause',concurrent:'Concurrent phase',cycle:'Collection cycle',stall:'Thread stall',safepoint:'JVM stop (safepoint)'};
const finite=n=>typeof n==='number'&&Number.isFinite(n);
const ms=n=>finite(n)?`${n<1?n.toFixed(3):n.toFixed(2)} ms`:'Not recorded';
const mib=n=>finite(n)?`${(n/1048576).toFixed(1)} MiB`:'Not recorded';
const title=e=>e.label.replace(/\s+[\d.,]+[KMGT].*$/,'').replace(/\s*\[.*$/,'').replace(/\s*\d{4}-\d\d-\d\dT.*$/,'').replace(/[,\s]+$/,'');
const el=(tag,text,cls)=>{const n=document.createElement(tag);if(text!==undefined)n.textContent=text;if(cls)n.className=cls;return n;};
const svg=(tag,attrs={},text)=>{const n=document.createElementNS('http://www.w3.org/2000/svg',tag);for(const [k,v] of Object.entries(attrs))n.setAttribute(k,String(v));if(text!==undefined)n.textContent=text;return n;};
function time(n,options){return formatGcTime(n,parsed?.sessions.find(s=>s.id===model.session)?.clock,options);}
function error(cause){$('gcError').hidden=false;$('gcError').textContent=(cause.message||String(cause))+(source?' The previous capture was kept.':'');}
function busy(on){$('gcStatus').textContent=on?'Reading and analyzing GC records locally…':'HotSpot / OpenJDK · Java 8–27 · analyzed locally';$('gcClear').disabled=!on&&!parsed;$('gcWorkspace').setAttribute('aria-busy',String(on));}
function reset(){hideTooltip();generation++;controller?.abort();client.cancel();parsed=model=source=focus=null;lines=[];selected=null;page=0;range=[0,1000];$('gcError').hidden=true;$('gcWorkspace').hidden=true;$('gcStart').hidden=false;$('gcFile').value='';syncSourceLinks([]);navigation.publish(null);busy(false);}
function begin(){const id=++generation;controller?.abort();client.cancel();$('gcError').hidden=true;busy(true);return id;}
async function accept(text,name,hostSourceId,id){
    if(id!==generation)return null;
    const result=await client.analyze(text);if(!result||id!==generation)return null;
    const budget=Number($('gcBudget').value);
    if(!finite(budget)||budget<=0||budget>60000)throw new Error('Correct the pause budget before loading another capture.');
    parsed=result;source={text,name,hostSourceId};lines=text.replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n').split('\n');
    findingPage=0;$('gcAllFindings').open=false;$('gcSummary').open=false;$('gcStops').open=false;
    page=0;range=[0,1000];$('gcType').value='all';$('gcSearch').value='';
    $('gcSession').replaceChildren(...parsed.sessions.map(s=>{const o=el('option');o.value=s.id;return o;}));
    $('gcFilename').textContent=name;$('gcWorkspace').hidden=false;$('gcStart').hidden=true;
    syncSourceLinks([hostSourceId]);recalculate(true);publishNavigation();
    return {events:parsed.events.length,segments:parsed.sessions.length};
}
async function onSources(sources){const id=begin();try{
    if(sources.length!==1)throw new Error('Choose one GC log at a time. JVM segments inside a file are analyzed separately.');
    const s=sources[0];return await accept(s.text,s.name,s.hostSourceId,id);
}catch(e){if(id===generation)error(e);throw e;}finally{if(id===generation)busy(false);}}
async function loadFiles(files){const id=begin();try{
    if(files.length!==1)throw new Error('Drop or choose one GC log at a time.');
    const file=files[0];if(file.size>MAX_GC_BYTES)throw new Error('The GC log exceeds 64 MiB. Split it into smaller captures.');
    const text=decodeCaptureText(await file.arrayBuffer(),{fatal:true});
    await accept(text,file.name,null,id);
}catch(e){if(id===generation)error(e);}finally{if(id===generation)busy(false);}}
async function loadExample(){const id=begin(),sample=examples[$('gcExample').value];controller=new AbortController();try{
    const response=await fetch(sample.url,{signal:controller.signal});if(!response.ok)throw new Error('The bundled GC example could not be read.');
    await accept(await response.text(),sample.name,null,id);
}catch(e){if(id===generation)error(e);}finally{if(id===generation)busy(false);}}

function recalculate(choose=false){
    if(!parsed)return;
    const budget=Number($('gcBudget').value);
    if(!finite(budget)||budget<=0||budget>60000){$('gcBudget').setAttribute('aria-invalid','true');$('gcError').hidden=false;$('gcError').textContent='Enter a pause budget greater than 0 and at most 60,000 ms. Existing results use the previous budget.';return;}
    $('gcBudget').removeAttribute('aria-invalid');$('gcError').hidden=true;
    const models=analyzeSegments(parsed,{pauseBudgetMs:budget});
    focus=null;model=models.get(Number($('gcSession').value));segments=segmentReviews(parsed.sessions,models);
    // Show which segments need attention before the reader has opened them.
    segments.forEach((segment,i)=>{const review=segments.length<2?'':segment.critical?` · ${segment.critical} critical`:segment.reviews?` · ${segment.reviews} to review`:'';
        $('gcSession').options[i].textContent=`Segment ${segment.number} · ${segment.collector}${review}`;});
    if(choose||!model.events.some(e=>e.id===selected)) selected=model.findings.find(f=>f.eventId!==null)?.eventId??model.events.find(e=>e.kind==='pause')?.id??model.events[0].id;
    const s=parsed.sessions.find(s=>s.id===model.session);
    const metadata = [s.collector];
    if (s.collector === 'Shenandoah') {
        metadata.push(s.shenandoahMode ? `Mode ${s.shenandoahMode} (line ${s.shenandoahModeLine})` : 'Mode not recorded');
    }
    const runtime = s.version === 8 ? `8 (${s.runtimeVersion})` : s.runtimeVersion;
    metadata.push(runtime ? `Java ${runtime} (line ${s.runtimeVersionLine})` : 'Java version not recorded');
    metadata.push(`${parsed.format} logging`, `${parsed.lineCount.toLocaleString()} lines`);
    $('gcMetadata').textContent = metadata.join(' · ');
    const stats=model.stats;
    const metrics=[['Recorded pauses',stats.pauses.toLocaleString(),'completed stop-the-world phases'],['Longest pause',ms(stats.maxPauseMs),`selected budget ${budget} ms`],['P95 pause',ms(stats.p95PauseMs),stats.pauses<20?'Small sample · nearest-rank estimate':'nearest-rank percentile'],['Observed pause share',stats.pauseShare===null||!stats.pauses?'Unavailable':stats.pauseShare.toFixed(2)+'%','observed event window · overlapping pauses merged'],['Review markers',model.findings.length.toLocaleString(),'JVM signals & transparent heuristics']];
    $('gcMetrics').replaceChildren(...metrics.map(([label,value,note],i)=>{const box=el('div',undefined,'gc-metric'+(i===4&&model.findings.length?' attention':''));box.append(el('span',label),el('strong',value),el('small',note));return box;}));
    const warnings=[...parsed.warnings];
    if(s.collector==='Unknown')warnings.push('The collector was not identified from recorded evidence. No collector-specific defaults are assumed.');
    $('gcWarnings').replaceChildren(...warnings.map(w=>el('p',w)));
    // An application can log thousands of failures; list a bounded number here.
    const own=model.findings.filter(f=>f.eventId===null),excluded=excludedSignals(parsed),signals=[...own.slice(0,50),...excluded.slice(0,50)];
    for(const f of signals){const button=el('button',`${f.severity} · ${findingTitle(f)} · line ${f.line}`,'gc-button');button.type='button';button.onclick=()=>revealFinding(f);$('gcWarnings').append(button);}
    if(own.length+excluded.length>signals.length)$('gcWarnings').append(el('p',`Showing ${signals.length.toLocaleString()} of ${(own.length+excluded.length).toLocaleString()} standalone JVM signals. View all findings lists every signal in the selected segment.`));
    $('gcCoverage').open=warnings.length>0||signals.length>0;$('gcStopsHint').hidden=model.stops!==null;
    renderSummary();renderStops();draw();renderTable();inspect();renderFindings();
}
function bounds(){const full=Math.max(1,(model.end??0)-(model.start??0));return [(model.start??0)+full*range[0]/1000,(model.start??0)+full*range[1]/1000];}
function eventFindings(id){return model.findings.filter(f=>f.eventId===id);}
function zoomTo(window){const full=Math.max(1,model.end-model.start);range=window.map(value=>(value-model.start)/full*1000);}
function select(id,{zoom=false,finding=null}={}){setInspector(true);selected=id;const e=model.events.find(e=>e.id===id);if(!e)return;
    focus=null;
    if(zoom&&e.startMs!==null){
        const own=finding??eventFindings(id)[0];
        mark(placeFinding(model,{id:0,eventId:id}),{finding,eventId:id,severity:own?.severity??'info',title:own?findingTitle(own):title(e),when:time(extentOf(e)[0])});
        zoomTo(eventWindow(model.events,e,model.start,model.end));
    }
    draw();inspect();renderTable();
    focusInspector();
}
/** Highlight a place and find what else was reported close to it. */
function mark(place,details){
    focus={...place,...details};focus.nearby=nearbyFindings(model,focus,focus);
    const percent=value=>Math.round((value-model.start)/Math.max(1,model.end-model.start)*100),low=percent(focus.from),high=focus.position==='between'?percent(focus.to):low;
    focus.share=focus.position==='exact'||focus.position==='between'?`${low===high?low:`${low}–${high}`}% into this JVM segment`:'';
}
function nearbyLabel(){const count=focus.nearby.items.length;return `${count.toLocaleString()} other finding${count===1?'':'s'} nearby`;}
function renderFocusBar(){
    const zoomed=range[0]>0||range[1]<1000,[from,to]=bounds(),timed=model.start!==null;
    $('gcFocusBar').hidden=!focus;$('gcFocusBar').className='gc-focus-bar '+(focus?.severity??'');
    const note=focus?`${focus.title} · ${focus.when}`:'';if($('gcFocusNote').textContent!==note)$('gcFocusNote').textContent=note;$('gcFocusShare').textContent=focus?.share??'';
    $('gcNearbyZoom').hidden=!focus?.nearby.items.length;if(focus)$('gcNearbyZoom').textContent='Show '+nearbyLabel();
    for(const [id,active] of [['gcZoomOut',zoomed],['gcZoomIn',timed&&to-from>1]]){$(id).disabled=!timed;$(id).setAttribute('aria-disabled',String(!active));}
    $('gcReset').classList.toggle('gc-zoomed',timed&&zoomed);
}
function renderNearby(){
    const box=$('gcNearby');box.hidden=!focus?.nearby.items.length;box.replaceChildren();if(box.hidden)return;
    // The closest ones matter most; the full list stays in View all findings.
    const shown=[...focus.nearby.items].sort((a,b)=>Math.abs(a.offset)-Math.abs(b.offset)||Math.abs(a.order)-Math.abs(b.order)).slice(0,6).sort((a,b)=>a.offset-b.offset||a.order-b.order);
    box.append(el('strong',nearbyLabel()),...shown.map(item=>{const button=el('button',undefined,'gc-nearby-finding '+item.finding.severity);button.type='button';
        button.append(el('span',findingTitle(item.finding)),el('small',offsetText(item)));button.onclick=()=>revealFinding(item.finding);return button;}));
    if(focus.nearby.items.length>shown.length)box.append(el('small',`The ${shown.length} closest are listed.`));
    box.append(el('small',`At most ${spanText(focus.nearby.radius)} between them${focus.nearby.items.some(i=>i.untimed)?'; a line without a timestamp counts from the interval it was written in':''}. Close in time does not prove a shared cause.`));
}
function zoomBy(factor){
    if(!model||model.start===null)return;
    const [from,to]=bounds(),marked=focus?(focus.from+focus.to)/2:null,center=marked!==null&&marked>=from&&marked<=to?marked:(from+to)/2;
    zoomTo(scaleWindow([from,to],factor,center,model.start,Math.max(model.end,model.start+1)));draw();
}
function setInspector(open){
    $('gcInspector').hidden=!open;
    $('gcInspector').parentElement.classList.toggle('details-hidden',!open);
    $('gcDetailsToggle').textContent=open?'Hide details':'Show details';
    $('gcDetailsToggle').setAttribute('aria-expanded',String(open));
}
function focusInspector(){
    const heading=$('gcEventTitle');heading.tabIndex=-1;heading.focus({preventScroll:true});
    if($('gcInspector').getBoundingClientRect().top>$('gcTimeline').getBoundingClientRect().bottom)heading.scrollIntoView({block:'nearest'});
}
// A finding is a place in the log to look at, so opening one always moves the chart there.
function openFinding(f){
    if(f.eventId!==null)select(f.eventId,{zoom:true,finding:f});else{inspectSignal(f);focusInspector();}
}
function revealFinding(f){openFinding(f);$('gcTimelineTitle').scrollIntoView({block:'nearest'});}
function openChartFindings(findings,index=0){
    openFinding(findings[index]);
    if(findings.length>1){
        const choices=$('gcClusterFindings');choices.hidden=false;
        choices.replaceChildren(el('span',`${findings.length} findings at this marker`,'gc-eyebrow'),...findings.map((f,i)=>{
            const button=el('button',`${i+1}. ${findingTitle(f)} · ${time(f.startMs)}`,'gc-cluster-choice');
            button.type='button';button.setAttribute('aria-pressed',String(i===index));
            button.onclick=()=>openChartFindings(findings,i);return button;
        }));
    }
    focusInspector();
}
function clearChartFindings(){$('gcClusterFindings').hidden=true;$('gcClusterFindings').replaceChildren();}
function draw(){
    if(!model)return;
    hideTooltip();
    const width=Math.max(240,$('gcTimeline').clientWidth),height=Math.max(280,Math.min(500,innerHeight-500)),left=56,right=width-15,plot=right-left,heapTop=focus?58:38;
    const extra=height-330,heapBase=138+extra*.55,pauseBase=252+extra*.9,otherBase=302+extra;
    const [from,to]=bounds(),span=Math.max(1,to-from),x=n=>left+(n-from)/span*plot;
    const chart=svg('svg',{viewBox:`0 0 ${width} ${height}`,role:'group','data-from':from,'data-to':to,'aria-label':'GC timeline. Select an event to inspect its evidence.'});
    const visible=model.events.filter(e=>{if(e.startMs===null)return false;const [begin,finish]=extentOf(e);return finish>=from&&begin<=to;});
    for(const id of ['gcFrom','gcTo','gcReset'])$(id).disabled=model.start===null;
    $('gcZoom').disabled=!focus&&!model.events.some(e=>e.id===selected&&e.startMs!==null);
    renderFocusBar();
    $('gcShowFindings').textContent=`View all ${model.findings.length} findings`;$('gcShowFindings').disabled=!model.findings.length;
    if(model.start===null){overview.update(model,range,'Unavailable');$('gcVisibleScope').textContent='Visible interval unavailable';$('gcAnnotationCount').textContent='No timed annotations';$('gcOverviewStart').textContent=$('gcOverviewEnd').textContent='';$('gcTimeline').replaceChildren(el('p','No usable timestamps were recorded. Inspect the completed phases in the event list.','gc-footnote'));$('gcAnnotations').replaceChildren();$('gcChartNote').textContent='Untimed events cannot be placed on a timeline.';$('gcRangeLabel').textContent='Time range unavailable';return;}
    const heap=visible.filter(e=>e.heap),maxHeap=Math.max(1,heap.reduce((m,e)=>Math.max(m,e.heap.before,e.heap.after,e.heap.capacity??0),0));
    const maxPause=Math.max(visible.reduce((m,e)=>Math.max(m,stopMs(e)??0),0),.01)*1.12;
    const hy=n=>heapBase-n/maxHeap*(heapBase-heapTop),py=n=>pauseBase-n/maxPause*(pauseBase-(182+extra*.55));
    const ticks=width<500?2:4;
    for(let i=0;i<=ticks;i++){const xx=left+plot*i/ticks;chart.append(svg('line',{x1:xx,x2:xx,y1:30,y2:otherBase,class:'gc-grid'}),svg('text',{x:xx,y:height-8,'text-anchor':i===0?'start':i===ticks?'end':'middle'},time(from+span*i/ticks,{compact:true,span})));}
    chart.append(svg('text',{x:0,y:19},'HEAP'),svg('text',{x:0,y:heapTop+2},`${(maxHeap/1048576).toFixed(0)} MiB`),svg('text',{x:0,y:heapBase+3},'0'),svg('text',{x:0,y:heapBase+33},model.stops?'STOP':'PAUSE'),svg('text',{x:0,y:heapBase+52},`${maxPause.toFixed(maxPause<1?2:0)} ms`),svg('text',{x:0,y:pauseBase+3},'0'),svg('text',{x:0,y:otherBase-9},'OTHER'));
    for(const yy of [heapBase,pauseBase,otherBase])chart.append(svg('line',{x1:left,x2:right,y1:yy,y2:yy,class:'gc-grid'}));
    const clip=svg('clipPath',{id:'gcPlotClip'});clip.append(svg('rect',{x:left,y:25,width:plot,height:otherBase-23}));const defs=svg('defs');defs.append(clip);chart.append(defs);
    const content=svg('g',{'clip-path':'url(#gcPlotClip)'});
    const focused=focus&&focus.to>=from&&focus.from<=to;
    if(focused){
        // Event findings have diamonds. Give nearby JVM lines without an event a place too.
        for(const {finding,place} of focus.nearby.items.filter(i=>i.finding.eventId===null).slice(0,50)){const at=(place.from+place.to)/2;if(at>=from&&at<=to)chart.append(svg('line',{x1:x(at),x2:x(at),y1:30,y2:otherBase,class:'gc-nearby-line '+finding.severity}));}
        // Below the marks and transparent to the pointer, so every mark stays selectable.
        const a=Math.max(left,x(focus.from)),b=Math.min(right,x(focus.to)),wide=Math.max(10,b-a),at=Math.max(left,Math.min(right-wide,(a+b-wide)/2));
        chart.append(svg('rect',{x:at,y:30,width:wide,height:otherBase-30,class:'gc-focus-band '+focus.severity,'data-from':focus.from,'data-to':focus.to}));
    }
    chart.append(content);
    // Bound SVG nodes by horizontal pixel buckets; raw samples stay in the table.
    const column=n=>Math.floor(x(n)),sampledHeap=sampleHeap(heap,column);
    if(sampledHeap.length){
        let previous=null;
        for(const e of sampledHeap){
            const before=[x(e.startMs),hy(e.heap.before)],after=[x(e.endMs),hy(e.heap.after)];
            if(previous&&e.startMs>=previous.endMs)content.append(svg('path',{d:`M${x(previous.endMs)},${hy(previous.heap.after)} L${before[0]},${before[1]}`,class:'gc-heap-guide'}));
            content.append(svg('path',{d:`M${before[0]},${before[1]} L${after[0]},${after[1]}`,class:'gc-heap-line'}));
            for(const [point,phase] of [[before,'before'],[after,'after']]){
                const dot=svg('circle',{cx:point[0],cy:point[1],r:2.6,class:`gc-heap-point ${phase}`});
                // Mouse inspection complements the keyboard-accessible event marks below.
                dot.addEventListener('pointerenter',()=>showEventTooltip(dot,e));
                dot.addEventListener('pointerleave',scheduleTooltipHide);
                dot.addEventListener('click',()=>select(e.id));content.append(dot);
            }
            previous=e;
        }
    }
    else chart.append(svg('text',{x:left+plot/2,y:85,'text-anchor':'middle'},'No total-heap samples recorded in this range'));
    if(model.pauseBudgetMs<=maxPause)content.append(svg('line',{x1:left,x2:right,y1:py(model.pauseBudgetMs),y2:py(model.pauseBudgetMs),class:'gc-budget-line'}));
    chart.append(svg('text',{x:right,y:model.pauseBudgetMs<=maxPause?py(model.pauseBudgetMs)-5:heapBase+33,'text-anchor':'end'},`${model.pauseBudgetMs} ms budget${model.pauseBudgetMs>maxPause?' · above scale':''}`));
    const byId=new Map();for(const f of model.findings){if(f.eventId!==null&&!byId.has(f.eventId))byId.set(f.eventId,f);}
    // A GC pause can lie inside a stop for other work, so it is drawn last and stays selectable.
    const marks=sampleMarks(visible,column,{reviewed:byId,selected}).sort((a,b)=>(b.kind==='safepoint')-(a.kind==='safepoint'));
    for(const e of marks){
        const [begin,finish]=extentOf(e);
        if(begin!==e.startMs||finish!==e.endMs){
            // The application was stopped for longer than the GC pause itself. This bar can
            // reach a neighbouring pause, so all of them lie below every mark.
            const xx=Math.max(left,x(begin)),yy=py(stopMs(e)),whole=svg('rect',{x:xx,y:yy,width:Math.max(3,Math.min(right,x(finish))-xx),height:Math.max(2,pauseBase-yy),rx:1,class:'gc-whole-stop'});
            whole.addEventListener('pointerenter',()=>showEventTooltip(whole,e));whole.addEventListener('pointerleave',scheduleTooltipHide);whole.addEventListener('click',()=>select(e.id));content.append(whole);
        }
    }
    for(const e of marks){
        const f=byId.get(e.id),pause=stopMs(e)!==null,xx=Math.max(left,x(e.startMs)),yy=pause?py(e.durationMs):e.kind==='stall'?otherBase-20:otherBase-28;
        const mark=svg('rect',{x:xx,y:yy,width:Math.max(3,Math.min(right-xx,x(e.endMs)-xx)),height:pause?Math.max(2,pauseBase-yy):e.kind==='stall'?15:8,rx:1,
            class:`gc-mark ${e.kind} ${e.id===selected?'selected':''}`,tabindex:0,role:'button','aria-label':`${time(e.startMs)}: ${title(e)}. ${ms(e.durationMs)}${f?'. '+findingTitle(f):''}`});
        bindTooltip(mark,()=>showEventTooltip(mark,e));
        if(f){const diamond=svg('path',{d:`M${xx+3},${yy-10} l4,4 -4,4 -4,-4 Z`,class:`gc-review-diamond ${f.severity}`});bindTooltip(diamond,()=>showEventTooltip(diamond,e));diamond.addEventListener('click',()=>openFinding(f));content.append(diamond);}
        mark.addEventListener('click',()=>select(e.id));mark.addEventListener('keydown',event=>{if(['Enter',' '].includes(event.key)){event.preventDefault();select(e.id);$('gcEventTitle').tabIndex=-1;$('gcEventTitle').focus({preventScroll:true});}});content.append(mark);
    }
    const candidates=model.findings.filter(f=>f.startMs!==null&&f.startMs>=from&&f.startMs<=to).sort((a,b)=>(b===focus?.finding)-(a===focus?.finding));
    currentAnnotations=[];const ids=new Set();for(const f of candidates){const key=f.eventId??'line:'+f.line;if(ids.has(key))continue;ids.add(key);currentAnnotations.push(f);if(currentAnnotations.length===3)break;}
    currentAnnotations.sort((a,b)=>a.startMs-b.startMs);
    // Nearby findings share a badge anchored to their actual time region.
    // Spreading badges evenly would imply anomalies at unrelated timestamps.
    const clusters=[];
    currentAnnotations.forEach((f,i)=>{const actual=x(f.startMs),last=clusters.at(-1);if(last&&actual-last.end<46){last.end=actual;last.indices.push(i);}else clusters.push({start:actual,end:actual,indices:[i]});});
    for(const cluster of clusters){
        const {indices,start,end}=cluster,label=indices.length>1?`${indices.length} findings`:String(indices[0]+1),half=indices.length>1?39:11,cx=Math.max(left+half,Math.min(right-half,(start+end)/2));
        const severity=indices.some(i=>currentAnnotations[i].severity==='critical')?'critical':indices.some(i=>currentAnnotations[i].severity==='warning')?'warning':'info';
        const group=svg('g',{class:`gc-annotation-group ${severity}`,tabindex:0,role:'button','aria-label':indices.map(i=>`Finding ${i+1}: ${findingTitle(currentAnnotations[i])}`).join('. ')});
        bindTooltip(group,()=>showFindingsTooltip(group,indices));
        const findings=indices.map(i=>currentAnnotations[i]);
        const reveal=()=>openChartFindings(findings);
        group.addEventListener('click',reveal);group.addEventListener('keydown',event=>{if(['Enter',' '].includes(event.key)){event.preventDefault();reveal();}});
        group.append(svg('line',{x1:start,x2:start,y1:31,y2:otherBase,class:'gc-annotation-line'}),svg('line',{x1:start,x2:cx,y1:31,y2:27,class:'gc-annotation-line'}),svg('rect',{x:cx-half,y:6,width:half*2,height:22,rx:11,class:'gc-annotation-dot'}),svg('text',{x:cx,y:21,class:'gc-annotation-number'},label));chart.append(group);
    }
    $('gcTimeline').replaceChildren(chart);if(focused)drawFocusLabel(chart,left,right);
    $('gcAnnotations').replaceChildren(...currentAnnotations.map((f,i)=>{const b=el('button',undefined,'gc-annotation '+f.severity);b.type='button';const copy=el('span');copy.append(el('strong',findingTitle(f)),el('small',`${time(f.startMs)} · ${f.severity} · line ${f.line}`));b.append(el('span',i+1),copy);b.addEventListener('click',()=>openFinding(f));return b;}));
    if(!currentAnnotations.length)$('gcAnnotations').append(el('p',focused&&focus.finding?'The selected finding is marked in the chart. No other review markers in this time range.':'No review markers in this time range. This does not establish overall application health.','gc-footnote'));
    $('gcChartNote').textContent=`${visible.length.toLocaleString()} events in range${marks.length<visible.length?`; ${marks.length.toLocaleString()} representative marks shown. All events remain in the table`:''}. Concurrent work is not stop-the-world time. ${candidates.length>3?'Showing up to 3 annotated events; use “With review markers” for event findings; standalone JVM signals appear under capture coverage.':''}`;
    const label=time(from)+' – '+time(to);$('gcRangeLabel').textContent=label;
    $('gcVisibleScope').textContent=`Visible interval: ${label} · ${visible.length.toLocaleString()} events`;
    $('gcAnnotationCount').textContent=`${currentAnnotations.length} annotated ${currentAnnotations.length===1?'event':'events'} in view`;
    $('gcOverviewStart').textContent=time(model.start);$('gcOverviewEnd').textContent=time(model.end);
    overview.update(model,range,label,focus);
}
/** Name the marked place beside its band. Only the title remains when the chart is too narrow. */
function drawFocusLabel(chart,left,right){
    const band=chart.querySelector('.gc-focus-band').getBBox(),text=svg('text',{y:46,class:'gc-focus-text'},`${focus.title} · ${focus.when}`),box=svg('rect',{y:32,height:20,rx:4,class:'gc-focus-label '+focus.severity});
    chart.append(box,text);
    if(text.getComputedTextLength()+16>right-left)text.textContent=focus.title;
    if(text.getComputedTextLength()+16>right-left){text.remove();box.remove();return;}
    const width=text.getComputedTextLength()+16,after=band.x+band.width+5,at=after+width<=right?after:Math.max(left,Math.min(right-width,band.x-width-5));
    box.setAttribute('x',at);box.setAttribute('width',width);text.setAttribute('x',at+8);
}
function renderSummary(){
    const others=segments.filter(segment=>segment.id!==model.session),box=$('gcSummary');
    const summary=captureSummary(model,parsed.warnings,others),alert=criticalAlert(model,{others,excluded:excludedSignals(parsed)});
    box.className='gc-summary '+summary.severity;
    $('gcSummaryHeadline').replaceChildren(el('span',summary.severity==='critical'?'Critical signal':summary.severity==='warning'?'Review':'Overview','gc-summary-severity'),...(alert?[el('span',alert+'.','gc-summary-alert')]:[]),el('strong',summary.headline));
    $('gcSummaryDetail').textContent=summary.detail;
}
let tooltipAnchor=null,tooltipTimer;
function hideTooltip(){clearTimeout(tooltipTimer);tooltipAnchor?.removeAttribute('aria-describedby');tooltipAnchor=null;$('gcTooltip').hidden=true;}
function scheduleTooltipHide(){clearTimeout(tooltipTimer);tooltipTimer=setTimeout(()=>{if(document.activeElement!==tooltipAnchor)hideTooltip();},160);}
function showTooltip(anchor,nodes){
    hideTooltip();tooltipAnchor=anchor;anchor.setAttribute('aria-describedby','gcTooltip');
    const tip=$('gcTooltip');tip.replaceChildren(...nodes);tip.hidden=false;
    positionTooltip();
}
function positionTooltip(){
    if(!tooltipAnchor)return;
    const tip=$('gcTooltip'),rect=tooltipAnchor.getBoundingClientRect(),box=tip.getBoundingClientRect();
    tip.style.left=Math.max(8,Math.min(innerWidth-box.width-8,rect.left+rect.width/2-box.width/2))+'px';
    tip.style.top=Math.max(8,rect.top-box.height-10>=8?rect.top-box.height-10:Math.min(innerHeight-box.height-8,rect.bottom+10))+'px';
}
function showEventTooltip(anchor,e){
    const facts=el('dl'),stop=e.safepoint,reach=['Time to reach',ms(stop?.reachingMs)],heap=['Heap',e.heap?`${mib(e.heap.before)} → ${mib(e.heap.after)}`:'Not recorded'];
    for(const [label,value] of [['Start',time(e.startMs)],[e.kind==='pause'?'Pause':e.kind==='safepoint'?'Whole stop':'Duration',ms(e.durationMs)],...(e.kind==='safepoint'?[reach]:[heap,...(stop?[['Whole stop',ms(stop.totalMs)],reach]:[])])])facts.append(el('dt',label),el('dd',value));
    const findings=eventFindings(e.id),list=el('div',undefined,'gc-tooltip-findings');
    for(const f of findings)list.append(el('p',`${f.severity==='critical'?'Critical':f.severity==='warning'?'Review':'Info'} · ${findingTitle(f)}`,f.severity));
    showTooltip(anchor,[el('span',`${kindNames[e.kind]}${e.gcId===null?'':` · GC(${e.gcId})`}`,'gc-eyebrow'),el('strong',title(e)),facts,list,el('small','Click or press Enter for event evidence.')]);
}
function showFindingsTooltip(anchor,indices){
    showTooltip(anchor,[el('strong',`${indices.length} annotated finding${indices.length===1?'':'s'} in this region`),...indices.map(i=>el('p',`${i+1}. ${findingTitle(currentAnnotations[i])} · ${time(currentAnnotations[i].startMs)}`)),el('small',indices.length===1?'Click or press Enter to open details.':'Click or press Enter to open details; switch findings in the detail panel.')]);
}
function bindTooltip(mark,show){mark.addEventListener('pointerenter',show);mark.addEventListener('pointerleave',scheduleTooltipHide);mark.addEventListener('focus',show);mark.addEventListener('blur',hideTooltip);}
$('gcTooltip').addEventListener('pointerenter',()=>clearTimeout(tooltipTimer));
$('gcTooltip').addEventListener('pointerleave',scheduleTooltipHide);
document.addEventListener('keydown',event=>{if(event.key==='Escape')hideTooltip();});
window.addEventListener('scroll',event=>{if(event.target instanceof Node&&$('gcTooltip').contains(event.target))return;if(document.activeElement===tooltipAnchor)positionTooltip();else hideTooltip();},true);
window.addEventListener('resize',()=>{hideTooltip();if(model)draw();});
function findingNode(f){
    const copy=describeFinding(f),box=el('div',undefined,'gc-finding '+f.severity);
    box.append(el('strong',`${f.severity==='critical'?'Critical':f.severity==='warning'?'Review':'Info'} · ${copy.title}`),el('p',copy.detail));
    if(f.rule==='jvm-signal'){const details=el('details');details.append(el('summary','Original JVM message'),el('pre',f.detail));box.append(details);}
    return box;
}
function renderFindings(){
    if(!model)return;
    $('gcAllFindingsTitle').textContent=`All ${model.findings.length} findings · whole JVM segment`;
    findingPage=Math.max(0,Math.min(findingPage,Math.ceil(model.findings.length/40)-1));
    const shown=model.findings.slice(findingPage*40,findingPage*40+40);
    $('gcFindingRows').replaceChildren(...shown.map(f=>{
        const button=el('button',undefined,'gc-finding-row '+f.severity);button.type='button';
        button.append(el('strong',`${f.severity} · ${findingTitle(f)}`),el('span',`${time(f.startMs)} · line ${f.line}${f.eventId===null?' · JVM signal':''}`));
        button.onclick=()=>revealFinding(f);return button;
    }));
    if(!shown.length)$('gcFindingRows').append(el('p','No findings in this segment.'));
    $('gcFindingCount').textContent=shown.length?`${findingPage*40+1}–${Math.min(findingPage*40+40,model.findings.length)} of ${model.findings.length}`:'0 findings';
    $('gcFindingPrev').disabled=findingPage===0;$('gcFindingNext').disabled=(findingPage+1)*40>=model.findings.length;
}
/** Evidence is one unbroken range, so it matches the opened source. It ends with the safepoint line. */
function evidenceEnd(e){return Math.max(e.endLine,e.safepoint?.line??0);}
function rawFor(e){return lines.slice(e.line-1,evidenceEnd(e)).join('\n');}
function stopFacts(s){
    // Java 8–12 log only the whole stop and the time to reach it. The rest is the difference.
    const rest=s.atMs===null&&s.reachingMs!==null?[['After all threads stopped',ms(Math.max(0,s.totalMs-s.reachingMs))]]:[];
    return [['Whole stop',ms(s.totalMs)],['Time to reach a safepoint',ms(s.reachingMs)],...(s.cleanupMs===null?[]:[['Cleanup',ms(s.cleanupMs)]]),...(s.atMs===null?rest:[['At safepoint',ms(s.atMs)]]),
        ...(s.leavingMs===null?[]:[['Leaving safepoint',ms(s.leavingMs)]]),...(s.threads?[['Threads running at the first check',`${s.threads.running.toLocaleString()} of ${s.threads.total.toLocaleString()}`]]:[])];
}
/** List why the JVM stopped. GC pauses alone do not show stops for other work. */
function renderStops(){
    const stops=model.stops,box=$('gcStops');box.hidden=!stops;if(!stops)return;
    $('gcStopsSummary').textContent=stopsSummary(stops,ms);
    $('gcStopRows').replaceChildren(...stops.operations.map(o=>{
        const row=el('tr'),cell=el('td'),button=el('button',o.operation,'gc-event-link');button.type='button';button.title='Show the longest of these stops';button.append(el('span',o.description));
        button.onclick=()=>{select(o.eventId,{zoom:true});$('gcTimelineTitle').scrollIntoView({block:'start'});};cell.append(button);
        row.append(cell,...[o.count.toLocaleString(),ms(o.totalMs),ms(o.longestMs),ms(o.longestReachingMs)].map(value=>el('td',value)));return row;
    }));
}
function inspect(){clearChartFindings();renderNearby();const e=model?.events.find(e=>e.id===selected);if(!e)return;$('gcEventTitle').textContent=title(e);const facts=el('dl');
    const duration=el('div');duration.append(el('span',e.kind==='pause'?'Stop-the-world pause':e.kind==='safepoint'?'Whole stop':'Duration'),el('strong',ms(e.durationMs)));
    const heap=el('div'),stop=e.safepoint;if(e.kind==='safepoint')heap.append(el('span','Time to reach a safepoint'),el('strong',ms(stop.reachingMs)));
    else heap.append(el('span','Heap change'),el('strong',e.heap?`${e.heap.after>e.heap.before?'+':e.heap.after<e.heap.before?'−':''}${mib(Math.abs(e.heap.after-e.heap.before))}`:'Not recorded'));
    $('gcEventHighlights').replaceChildren(duration,heap);
    const rows=e.kind==='safepoint'?[['Kind',kindNames[e.kind]],['Reason',operationName(stop)],['Meaning',describeOperation(stop)],['Start',time(e.startMs)],...stopFacts(stop)]
        :[['Kind',kindNames[e.kind]],['GC ID',e.gcId===null?'Not recorded':'GC('+e.gcId+')'],['Start',time(e.startMs)],['Duration',ms(e.durationMs)+(e.durationDerived?' (from timestamps)':'')],['Heap before',mib(e.heap?.before)],['Heap after',mib(e.heap?.after)],['Reported capacity',mib(e.heap?.capacity)],...(stop?[...(stop.operation?[['JVM operation',stop.operation]]:[]),...stopFacts(stop)]:[])];
    for(const [name,value] of rows){facts.append(el('dt',name),el('dd',value));}
    $('gcEventFacts').replaceChildren(facts);$('gcEventFindings').replaceChildren(...eventFindings(e.id).map(findingNode));
    $('gcRawLocation').textContent=`lines ${e.line}–${evidenceEnd(e)}`;$('gcRaw').textContent=rawFor(e);$('gcInspector').dataset.selectedId=e.id;
    bindSourceButton($('gcSource'),source.hostSourceId?{sourceId:source.hostSourceId,startLine:e.line,endLine:evidenceEnd(e)}:null);
}
function inspectSignal(f){setInspector(true);clearChartFindings();selected=null;
    const place=placeFinding(model,f),when=place?placementText(place,time):'Not on this timeline';
    if(place){mark(place,{finding:f,eventId:null,severity:f.severity,title:findingTitle(f),when});zoomTo(findingWindow(model,f,place));}else focus=null;
    renderNearby();
    draw();renderTable();$('gcInspector').removeAttribute('data-selected-id');$('gcEventTitle').textContent=findingTitle(f);$('gcEventHighlights').replaceChildren();
    const facts=el('dl');facts.append(el('dt','Time'),el('dd',when));if(place&&place.time===null)facts.append(el('dt','Source'),el('dd','Line order; this line has no timestamp'));
    $('gcEventFacts').replaceChildren(facts);$('gcEventFindings').replaceChildren(findingNode(f));$('gcRawLocation').textContent='line '+f.line;$('gcRaw').textContent=lines[f.line-1]||'';bindSourceButton($('gcSource'),source.hostSourceId?{sourceId:source.hostSourceId,startLine:f.line,endLine:f.line}:null);}
function renderTable(){if(!model)return;const type=$('gcType').value,query=$('gcSearch').value.toLowerCase();const foundIds=new Set(model.findings.map(f=>f.eventId));
    const filtered=model.events.filter(e=>(type==='all'||type==='findings'?type!=='findings'||foundIds.has(e.id):e.kind===type)&&(`${e.label} GC(${e.gcId})`.toLowerCase().includes(query)));
    page=Math.max(0,Math.min(page,Math.ceil(filtered.length/40)-1));const shown=filtered.slice(page*40,page*40+40);
    $('gcRows').replaceChildren(...shown.map(e=>{const tr=el('tr');tr.dataset.selected=String(e.id===selected);const button=el('button',title(e),'gc-event-link');button.type='button';button.append(el('span',`${kindNames[e.kind]} · ${e.gcId===null?'line '+e.line:'GC('+e.gcId+')'}`));button.addEventListener('click',()=>{$('gcTimelineTitle').scrollIntoView({block:'nearest'});select(e.id,{zoom:true});});const cell=el('td');cell.append(button);tr.append(el('td',time(e.startMs)),cell,el('td',ms(e.durationMs)),el('td',e.heap?`${mib(e.heap.before)} → ${mib(e.heap.after)}`:e.kind==='safepoint'?'—':'Not recorded'));
        const fs=eventFindings(e.id),review=el('td');if(fs.length){const badge=el('span',undefined,'gc-badge '+fs[0].severity),icon=svg('svg',{viewBox:'0 0 16 16','aria-hidden':'true'});icon.append(svg('path',{d:fs[0].severity==='critical'?'M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1m0 3v5m0 2v1':fs[0].severity==='info'?'M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1m0 6v5m0-8v1':'M8 1 15 14H1Z M8 5v4m0 2v1'}));badge.append(icon,el('span',`${fs.length} ${fs[0].severity==='info'?'info':'review'}`));review.append(badge);}else review.textContent='—';tr.append(review);return tr;}));
    if(!shown.length){const tr=el('tr'),td=el('td','No events match these filters.');td.colSpan=5;tr.append(td);$('gcRows').append(tr);}
    $('gcCount').textContent=filtered.length?`${page*40+1}–${Math.min(page*40+40,filtered.length)} of ${filtered.length.toLocaleString()} events`:'0 events';$('gcPrev').disabled=page===0;$('gcNext').disabled=(page+1)*40>=filtered.length;
}
const navigation=createHostNavigation(selection=>{
    const e=parsed.events.find(e=>e.id===selection);if(!e)return;
    if(model.session!==e.session){$('gcSession').value=e.session;range=[0,1000];recalculate(true);}select(e.id,{zoom:true});
});
function publishNavigation(){const items=parsed.events,stops=items.filter(e=>e.kind==='safepoint').length;navigation.publish({count:items.length,summary:`${items.length-stops} GC events · ${stops?`${stops} other JVM stops · `:''}${parsed.sessions.length} JVM segment(s)`,children:(key,offset=0)=>{
    if(key)return {total:0,items:[]};return {total:items.length,items:items.slice(offset,offset+100).map(e=>({key:`event:0:${e.id}`,kind:'event',label:title(e).replace(/[\x00-\x1f\x7f]/g,' ').slice(0,240),description:ms(e.durationMs),children:false}))};},resolve:key=>{const m=key.match(/^event:0:(\d+)$/);if(!m)throw new Error('Unknown GC event');return Number(m[1]);}});}
$('gcOpen').onclick=()=>$('gcFile').click();$('gcFile').onchange=()=>loadFiles([...$('gcFile').files]);$('gcSample').onclick=loadExample;$('gcClear').onclick=reset;
$('gcBudget').onchange=()=>recalculate();$('gcSession').onchange=()=>{range=[0,1000];page=0;recalculate(true);};
$('gcZoom').onclick=()=>focus?.finding?openFinding(focus.finding):select(selected,{zoom:true});$('gcReset').onclick=()=>{range=[0,1000];draw();};
$('gcZoomOut').onclick=()=>zoomBy(3);$('gcZoomIn').onclick=()=>zoomBy(1/3);$('gcNearbyZoom').onclick=()=>{zoomTo(focus.nearby.window);draw();};
const minRange=()=>Math.min(1,1000/Math.max(1,model.end-model.start));
$('gcFrom').oninput=()=>{range[0]=Math.max(0,Math.min(Number($('gcFrom').value),range[1]-minRange()));draw();};
$('gcTo').oninput=()=>{range[1]=Math.min(1000,Math.max(Number($('gcTo').value),range[0]+minRange()));draw();};
const overview=createOverview({element:$('gcOverview'),plot:$('gcOverviewPlot'),marker:$('gcOverviewFocus'),selection:$('gcWindow'),from:$('gcFrom'),to:$('gcTo'),getRange:()=>range,onChange:(next,render)=>{range=next;if(render&&model)draw();}});
$('gcDetailsToggle').onclick=()=>{setInspector($('gcInspector').hidden);draw();};
$('gcShowFindings').onclick=()=>{$('gcAllFindings').open=true;renderFindings();$('gcAllFindingsTitle').focus();$('gcAllFindings').scrollIntoView({block:'start'});};
$('gcFindingPrev').onclick=()=>{findingPage--;renderFindings();};$('gcFindingNext').onclick=()=>{findingPage++;renderFindings();};
$('gcType').onchange=()=>{page=0;renderTable();};$('gcSearch').oninput=()=>{page=0;renderTable();};$('gcPrev').onclick=()=>{page--;renderTable();};$('gcNext').onclick=()=>{page++;renderTable();};
$('gcCopy').onclick=async()=>{try{await writeClipboard($('gcRaw').textContent);$('gcStatus').textContent='Event evidence copied.';}catch(e){error(e);}};
bindCaptureDrop(loadFiles, { onActive: active => { $('gcDropOverlay').hidden = !active; }, onError: error });
new ResizeObserver(()=>{if(model)draw();}).observe($('gcTimeline'));
bindHostInputs({fileInput:$('gcFile'),onSources});
