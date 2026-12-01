/*
 * Nine Men's Morris AI — game + application logic
 *
 * ES module. Imports { t, applyStaticI18n } from ./i18n.js and translates the
 * static markup on boot. All user-facing strings go through t(); AI prompt
 * and system strings intentionally remain English.
 *
 * Game: full nine men's morris rules on the classic 24-point board —
 * placement of nine pieces each, mills that capture, sliding along the lines,
 * flying when down to three pieces — plus a negamax search with an
 * evaluation over mills, blocking and mobility as the built-in offline
 * opponent. Playable offline against the built-in engine.
 *
 * Optional AI opponent via any OpenAI-compatible chat-completions endpoint
 * (BYOK — bring your own key); every AI move is validated against the legal
 * moves for the position before being applied, with up to three re-asks on
 * illegal replies. Captures after a mill are always chosen by the engine.
 * Storage: localStorage key 'ninemensmorris-ai' (kept for save compatibility).
 */

import { t, applyStaticI18n } from './i18n.js';
const AI_LANG_NAME={en:'English',zh:'Chinese',hi:'Hindi',es:'Spanish',fr:'French',id:'Indonesian',pt:'Portuguese',ru:'Russian',ar:'Arabic',ja:'Japanese',ko:'Korean',vn:'Vietnamese'}[(document.documentElement.lang||'en').slice(0,2).toLowerCase()]||'English';
const AI_LANG_NOTE='\nWrite the "thought" field in '+AI_LANG_NAME+'.';


applyStaticI18n();

(function(){
'use strict';

/* ===== RULES START ===== */
const P=1;                 /* the human */
const A=2;                 /* the AI */
const HAND=9;              /* pieces each */
/* Sliding moves without a capture; reaching this many is a draw (checked once
   per human turn, so it fires within one ply of the threshold). */
const DRAW_PLIES=50;

/* 24 points on a 7x7 lattice: three nested squares plus the four spokes. */
const POINTS=[
  [0,0],[3,0],[6,0],[6,3],[6,6],[3,6],[0,6],[0,3],
  [1,1],[3,1],[5,1],[5,3],[5,5],[3,5],[1,5],[1,3],
  [2,2],[3,2],[4,2],[4,3],[4,4],[3,4],[2,4],[2,3]
];
const LINES=[
  [0,1,2],[6,5,4],[0,7,6],[2,3,4],            /* outer square */
  [8,9,10],[14,13,12],[8,15,14],[10,11,12],    /* middle square */
  [16,17,18],[22,21,20],[16,23,22],[18,19,20], /* inner square */
  [7,15,23],[3,11,19],[1,9,17],[5,13,21]       /* the four spokes */
];
/**
 * Build ADJ: for each point, the indices of points reachable in one slide
 * along a mill line (used for sliding-phase move generation).
 */
const ADJ=(function(){
  const adj=[];
  for(let i=0;i<24;i++) adj.push([]);
  /**
   * Adds a bidirectional adjacency between two points.
   * @param {number} a - point index
   * @param {number} b - point index
   */
  const add=function(a,b){ if(adj[a].indexOf(b)<0) adj[a].push(b); if(adj[b].indexOf(a)<0) adj[b].push(a); };
  LINES.forEach(function(l){ add(l[0],l[1]); add(l[1],l[2]); });
  return adj;
})();
/**
 * Build LINES_OF: for each point, the indices of the mill lines through it.
 */
const LINES_OF=(function(){
  const out=[];
  for(let i=0;i<24;i++) out.push([]);
  LINES.forEach(function(l,idx){ l.forEach(function(p){ out[p].push(idx); }); });
  return out;
})();

const LETTERS='abcdefg';
/**
 * Board point name in letter+number form ('d2').
 * @param {number} i - point index 0-23
 * @returns {string} e.g. 'd2'
 */
function pointName(i){ return LETTERS[POINTS[i][0]]+(POINTS[i][1]+1); }
/**
 * Parse a point name like 'd2' back to its index.
 * @param {string} s - user/model input
 * @returns {number} point index, or -1 when unparseable/off-board
 */
function pointFromName(s){
  const m=String(s||'').toLowerCase().replace(/\s+/g,'').match(/^([a-g])([1-7])$/);
  if(!m) return -1;
  const c=LETTERS.indexOf(m[1]), r=Number(m[2])-1;
  for(let i=0;i<24;i++) if(POINTS[i][0]===c && POINTS[i][1]===r) return i;
  return -1;
}

/**
 * Fresh game state: empty board, full hands, human (P) to move.
 * @returns {object} state {pts,hand,turn,removing,winner,quiet}
 */
function newState(){
  return {pts:new Array(24).fill(0),hand:[0,HAND,HAND],turn:P,removing:0,winner:0,quiet:0};
}
/**
 * Copy a state; board and hand arrays are copied, scalars shared.
 * @param {object} st - state to clone
 * @returns {object} independent copy
 */
function clone(st){
  return {pts:st.pts.slice(),hand:st.hand.slice(),turn:st.turn,removing:st.removing,winner:st.winner,quiet:st.quiet};
}
/**
 * Count pieces of a side currently on the board.
 * @param {number[]} pts - board array (0 empty, P, A)
 * @param {number} who - side to count (P or A)
 * @returns {number} on-board piece count
 */
function countOn(pts,who){
  let n=0;
  for(let i=0;i<24;i++) if(pts[i]===who) n++;
  return n;
}
/**
 * Total pieces a side owns: on board plus still in hand.
 * @param {object} st - state
 * @param {number} who - side (P or A)
 * @returns {number} pieces remaining for that side
 */
function totalOf(st,who){ return countOn(st.pts,who)+st.hand[who]; }
/**
 * Indices of all empty board points.
 * @param {number[]} pts - board array
 * @returns {number[]} empty point indices
 */
function empties(pts){
  const out=[];
  for(let i=0;i<24;i++) if(!pts[i]) out.push(i);
  return out;
}
/**
 * Whether point p lies on a completed mill: some line through p has all
 * three points held by who.
 * @param {number[]} pts - board array
 * @param {number} who - side (P or A)
 * @param {number} p - point index
 * @returns {boolean} true if p is part of a mill for who
 */
function isMill(pts,who,p){
  const lines=LINES_OF[p];
  for(let k=0;k<lines.length;k++){
    const l=LINES[lines[k]];
    if(pts[l[0]]===who && pts[l[1]]===who && pts[l[2]]===who) return true;
  }
  return false;
}
/**
 * Number of completed mills on the board for a side.
 * @param {number[]} pts - board array
 * @param {number} who - side (P or A)
 * @returns {number} mill count
 */
function millCount(pts,who){
  let n=0;
  for(let k=0;k<LINES.length;k++){
    const l=LINES[k];
    if(pts[l[0]]===who && pts[l[1]]===who && pts[l[2]]===who) n++;
  }
  return n;
}
/**
 * Indices (into LINES) of the completed mills for a side.
 * @param {number[]} pts - board array
 * @param {number} who - side (P or A)
 * @returns {number[]} mill line indices
 */
function millsOf(pts,who){
  const out=[];
  for(let k=0;k<LINES.length;k++){
    const l=LINES[k];
    if(pts[l[0]]===who && pts[l[1]]===who && pts[l[2]]===who) out.push(k);
  }
  return out;
}

/* Pieces that may be taken: outside mills first, a mill piece only if every piece is in a mill. */
/**
 * Points the capturing side may take: pieces outside mills first; mill
 * pieces only when every enemy piece is in a mill.
 * @param {number[]} pts - board array
 * @param {number} who - capturing side
 * @returns {number[]} legal capture targets
 */
function captureTargets(pts,who){
  const opp=3-who;
  const free=[], all=[];
  for(let p=0;p<24;p++){
    if(pts[p]!==opp) continue;
    all.push(p);
    if(!isMill(pts,opp,p)) free.push(p);
  }
  return free.length?free:all;
}

/* "Flying": hand empty AND exactly three pieces on the board → may slide to
   any empty point, not just along lines. */
/**
 * 'Flying' rule: hand empty and exactly three pieces left → may move to any
 * empty point, not just line-adjacent ones.
 * @param {object} st - state
 * @param {number} who - side
 * @returns {boolean} true when who may fly
 */
function flying(st,who){
  return st.hand[who]===0 && countOn(st.pts,who)===3;
}
/**
 * Legal destinations for the piece at p: any empty point when flying,
 * otherwise only empty points adjacent along a mill line.
 * @param {object} st - state
 * @param {number} who - side owning the piece
 * @param {number} p - point index of the piece
 * @returns {number[]} destination point indices
 */
function slideTargets(st,who,p){
  const out=[];
  if(flying(st,who)){
    for(let q=0;q<24;q++) if(!st.pts[q]) out.push(q);
    return out;
  }
  const adj=ADJ[p];
  for(let k=0;k<adj.length;k++) if(!st.pts[adj[k]]) out.push(adj[k]);
  return out;
}

/* Base moves for the side to move (no captures yet). */
/* Two phases: while pieces remain in hand you may place anywhere; afterwards
   you slide (or fly). */
/**
 * All non-capture moves for the side to move: placements while pieces
 * remain in hand, otherwise slides (or flights).
 * @param {object} st - state
 * @returns {object[]} moves {type:'place'|'move', to, from?}
 */
function baseMoves(st){
  const who=st.turn, out=[];
  if(st.hand[who]>0){
    const free=empties(st.pts);
    for(let k=0;k<free.length;k++) out.push({type:'place',to:free[k]});
    return out;
  }
  for(let p=0;p<24;p++){
    if(st.pts[p]!==who) continue;
    const targets=slideTargets(st,who,p);
    for(let k=0;k<targets.length;k++) out.push({type:'move',from:p,to:targets[k]});
  }
  return out;
}

/**
 * Whether the side to move has any legal capture right now.
 * @param {object} st - state
 * @returns {boolean}
 */
function canCapture(st){
  return captureTargets(st.pts,st.turn).length>0;
}

/* quiet counts consecutive moves (placements don't advance it) with no
   capture — the draw counter. A mill keeps the turn on `removing` so the
   capture is a separate ply. */
/**
 * Apply a placement/slide and handle the mill-capture sub-turn: `removing`
 * is set (turn kept) when a mill was formed and a capture is pending.
 * @param {object} st - state before the move
 * @param {object} move - {type:'place'|'move', from?, to}
 * @returns {object} new state after the move
 */
function applyBase(st,move){
  const c=clone(st);
  c.quiet=move.type==='move'?st.quiet+1:st.quiet;
  if(move.type==='place'){
    c.pts[move.to]=st.turn;
    c.hand=c.hand.slice();
    c.hand[st.turn]=c.hand[st.turn]-1;
  }else{
    c.pts[move.from]=0;
    c.pts[move.to]=st.turn;
  }
  const mill=isMill(c.pts,st.turn,move.to);
  if(mill && captureTargets(c.pts,st.turn).length){
    c.removing=st.turn;
    c.turn=st.turn;
  }else{
    c.removing=0;
    c.turn=3-st.turn;
  }
  checkWinner(c,st.turn);
  return c;
}

/**
 * Apply the capture half of a mill: remove the enemy piece at `point` and
 * pass the turn; also resets the quiet-move counter.
 * @param {object} st - state with `removing` set
 * @param {number} point - enemy point to remove
 * @returns {object} new state
 */
function applyCapture(st,point){
  const c=clone(st);
  const who=st.turn;
  c.pts[point]=0;
  c.removing=0;
  c.turn=3-who;
  c.quiet=0;
  checkWinner(c,who);
  return c;
}

/* `who` just moved: if their opponent is down to two pieces in total, they win. */
/**
 * Set st.winner when the opponent of `who` is reduced below three pieces
 * in total. Mutates st; skipped while `who` still owes a mill capture.
 * @param {object} st - state (mutated)
 * @param {number} who - side that just moved
 */
function checkWinner(st,who){
  if(st.removing===who) return;
  if(totalOf(st,3-who)<3) st.winner=who;
}

/* All child states: a move, plus every capture it earns. */
/**
 * All child states of st: each base move plus every capture it earns
 * (a mill capture is a separate ply).
 * @param {object} st - state
 * @returns {object[]} successor states; empty when over or stuck
 */
function expand(st){
  const out=[];
  if(st.winner) return out;
  if(st.removing){
    const targets=captureTargets(st.pts,st.turn);
    for(let k=0;k<targets.length;k++) out.push(applyCapture(st,targets[k]));
    return out;
  }
  const moves=baseMoves(st);
  for(let k=0;k<moves.length;k++){
    const child=applyBase(st,moves[k]);
    if(child.removing){
      const targets=captureTargets(child.pts,child.turn);
      for(let t=0;t<targets.length;t++) out.push(applyCapture(child,targets[t]));
    }else{
      out.push(child);
    }
  }
  return out;
}

/* ---------- evaluation ---------- */
/**
 * Total slide destinations across all of a side's on-board pieces
 * (0 while pieces remain in hand — they are not mobile yet).
 * @param {object} st - state
 * @param {number} who - side
 * @returns {number} mobility score
 */
function mobilePieceCount(st,who){
  if(st.hand[who]>0) return 0;
  let n=0;
  for(let p=0;p<24;p++){
    if(st.pts[p]!==who) continue;
    n+=slideTargets(st,who,p).length;
  }
  return n;
}

/**
 * Count lines holding exactly two of who's pieces and no enemy piece —
 * 'open threes' one move away from a mill.
 * @param {number[]} pts - board array
 * @param {number} who - side
 * @returns {number} open-three count
 */
function openThrees(pts,who){
  let n=0;
  for(let k=0;k<LINES.length;k++){
    const l=LINES[k];
    let mine=0, opp=0;
    for(let j=0;j<3;j++){
      if(pts[l[j]]===who) mine++;
      else if(pts[l[j]]) opp++;
    }
    if(!opp && mine===2) n++;
  }
  return n;
}

/**
 * On-board pieces of who with no legal slide destination.
 * @param {object} st - state
 * @param {number} who - side
 * @returns {number} blocked piece count
 */
function blockedPieces(st,who){
  if(st.hand[who]>0) return 0;
  let n=0;
  for(let p=0;p<24;p++){
    if(st.pts[p]===who && sliding(st,who,p)===false) n++;
  }
  return n;
}
/**
 * Whether the piece at p has at least one legal slide destination.
 * @param {object} st - state
 * @param {number} who - side
 * @param {number} p - point index
 * @returns {boolean}
 */
function sliding(st,who,p){ return slideTargets(st,who,p).length>0; }

/* Weighted positional eval: piece count dominates, then mills, open threes
   (two-in-a-line with an empty third), mobility and blocked pieces. */
/**
 * Weighted positional score from `me`'s perspective: material dominates,
 * then mills, open threes and mobility, minus blocked pieces.
 * @param {object} st - state
 * @param {number} me - side to evaluate for
 * @returns {number} evaluation score
 */
function evaluate(st,me){
  const opp=3-me;
  let score=0;
  score+=(totalOf(st,me)-totalOf(st,opp))*120;
  score+=(millCount(st.pts,me)-millCount(st.pts,opp))*55;
  score+=(openThrees(st.pts,me)-openThrees(st.pts,opp))*14;
  score+=(mobilePieceCount(st,me)-mobilePieceCount(st,opp))*6;
  score-=(blockedPieces(st,me)-blockedPieces(st,opp))*10;
  return score;
}

/* WIN is far outside the eval range so any forced win beats any quiet eval. */
const WIN=1000000;
const ABORT={abort:true};
let searchedNodes=0, searchDeadline=0;

/**
 * Negamax search with alpha-beta pruning to `depth` plies.
 * @param {object} st - state
 * @param {number} depth - remaining plies
 * @param {number} alpha - alpha bound
 * @param {number} beta - beta bound
 * @returns {number} score from the side-to-move's view (±WIN on end)
 * @throws {object} ABORT sentinel when the search deadline passes
 */
function negamax(st,depth,alpha,beta){
  if(st.winner) return st.winner===st.turn?WIN:-WIN;
  if(depth<=0) return evaluate(st,st.turn);
  /* Deadline checked every 2048 nodes (bitmask) to keep the clock-read cheap. */
  if(searchDeadline && (++searchedNodes & 2047)===0 && Date.now()>searchDeadline) throw ABORT;
  const kids=expand(st);
  /* No legal children and not already won = the side to move is stuck. */
  if(!kids.length) return -WIN;
  let best=-Infinity;
  for(let k=0;k<kids.length;k++){
    const v=-negamax(kids[k],depth-1,-beta,-alpha);
    if(v>best){ best=v; if(v>alpha) alpha=v; }
    if(alpha>=beta) break;
  }
  return best;
}

/* Shuffle for variety, then run the search. */
/**
 * Fisher-Yates shuffle, in place.
 * @param {Array} arr - array to shuffle
 * @returns {Array} the same array, shuffled
 */
function shuffle(arr){
  for(let i=arr.length-1;i>0;i--){
    const j=(Math.random()*(i+1))|0;
    const t=arr[i]; arr[i]=arr[j]; arr[j]=t;
  }
  return arr;
}

/* Shuffle before sorting so equal-eval moves keep a random order — ties are
   broken randomly at the root for variety. */
/**
 * Score every root move to `depth` and return all moves tied for best —
 * the caller picks randomly among them for variety.
 * @param {object} st - state
 * @param {number} depth - search depth
 * @returns {object[]} best-scoring child states
 */
function searchRoot(st,depth){
  const kids=shuffle(expand(st));
  kids.sort(function(a,b){ return evaluate(b,st.turn)-evaluate(a,st.turn); });
  let best=-Infinity, bestKids=[];
  for(let k=0;k<kids.length;k++){
    const v=-negamax(kids[k],depth-1,-Infinity,Infinity);
    if(v>best){ best=v; bestKids=[kids[k]]; }
    else if(v===best) bestKids.push(kids[k]);
  }
  return bestKids;
}

/* Iterative deepening: deepen while there is time, keep the last finished depth.
   ABORT unwinds the stack when the deadline hits; bestKids then holds the
   previous completed depth's result. */
/**
 * Pick the engine's move: iterative deepening until the deadline, then a
 * random choice among the best moves of the last completed depth.
 * @param {object} st - state (side to move = AI)
 * @param {number} maxDepth - depth cap
 * @param {number} timeMs - soft time budget; 0 = no deadline
 * @returns {object|null} move {type,from,to} or null when no move exists
 */
function chooseMove(st,maxDepth,timeMs){
  if(st.winner) return null;
  const all=expand(st);
  if(!all.length) return null;
  const cap=maxDepth||6;
  searchedNodes=0;
  searchDeadline=timeMs?Date.now()+timeMs:0;
  let bestKids=null;
  try{
    for(let d=1;d<=cap;d++){
      const kids=searchRoot(st,d);
      if(kids.length) bestKids=kids;
      if(searchDeadline && Date.now()>searchDeadline) break;
    }
  }catch(err){
    if(err!==ABORT) throw err;
  }
  searchDeadline=0;
  const pick=(bestKids&&bestKids.length)?bestKids[(Math.random()*bestKids.length)|0]:all[0];
  return diffMove(st,pick);
}

/* Work out which move (and capture) turned st into next. */
/**
 * Recover which move (and capture) produced `next` from `st`, by diffing
 * the two boards.
 * @param {object} st - state before the move
 * @param {object} next - state after the move
 * @returns {object} {type:'place'|'move', from, to, capture}
 */
function diffMove(st,next){
  const who=st.turn;
  let from=-1, to=-1, captured=-1;
  for(let p=0;p<24;p++){
    if(st.pts[p]===who && next.pts[p]!==who) from=p;
    if(st.pts[p]!==who && next.pts[p]===who) to=p;
    if(st.pts[p]!==0 && st.pts[p]!==who && next.pts[p]===0) captured=p;
  }
  if(st.hand[who]>0) from=-1;
  return {type:from<0?'place':'move',from:from,to:to,capture:captured};
}

/**
 * Find an enemy point present in st but removed in next (the captured
 * piece).
 * @param {object} st - state before
 * @param {object} next - state after
 * @returns {number} captured point index or -1
 */
function findCapture(st,next){
  for(let p=0;p<24;p++){
    if(st.pts[p] && !next.pts[p] && st.pts[p]!==st.turn) return p;
  }
  return -1;
}

/* ---------- model helpers (pure) ---------- */
/**
 * Render the board as a 7x7 ASCII grid for the model prompt.
 * @param {object} st - state
 * @returns {string} grid text with row numbers and a-g column footer
 */
function boardText(st){
  const grid=[];
  for(let r=0;r<7;r++) grid.push(new Array(7).fill('.'));
  POINTS.forEach(function(pt,i){
    const v=st.pts[i];
    grid[pt[1]][pt[0]]=v===P?'X':(v===A?'O':'.');
  });
  const rows=grid.map(function(row,r){ return (r+1)+' '+row.join(' '); });
  rows.push('  a b c d e f g');
  return rows.join('\n');
}

/**
 * Compact text form of a move: 'd2' for a placement, 'd2-d3' for a slide.
 * @param {object} move - move {type,to,from?}
 * @returns {string} move text
 */
function moveText(move){
  if(!move) return '';
  if(move.type==='place') return pointName(move.to);
  return pointName(move.from)+'-'+pointName(move.to);
}

/* Placements have no origin, so compare by kind and destination. */
/**
 * Whether two moves are identical; placements compare by destination only.
 * @param {object} a - move or null
 * @param {object} b - move or null
 * @returns {boolean}
 */
function sameMove(a,b){
  if(!a||!b) return false;
  if(a.type!==b.type || a.to!==b.to) return false;
  return a.type==='place' ? true : a.from===b.from;
}

/* Accept "d2", "d2-d3", "d2 d3", "d2 to d3". */
/**
 * Parse free text ('d2', 'd2-d3', 'd2 d3', 'd2 to d3') into a legal move.
 * @param {string} str - raw input
 * @param {object[]} legal - legal moves to match against
 * @returns {object|null} matching move or null
 */
function parseMoveText(str,legal){
  const s=String(str||'').toLowerCase().replace(/\s+/g,' ').trim();
  for(let k=0;k<legal.length;k++){
    const m=legal[k];
    if(moveText(m)===s.replace(/ /g,'')) return m;
  }
  const parts=s.match(/[a-g][1-7]/g)||[];
  if(parts.length===1) return legal.filter(function(m){ return m.type==='place' && pointName(m.to)===parts[0]; })[0]||null;
  if(parts.length>=2){
    const from=pointFromName(parts[0]), to=pointFromName(parts[1]);
    return legal.filter(function(m){ return m.type==='move' && m.from===from && m.to===to; })[0]||null;
  }
  return null;
}
/* ===== RULES END ===== */

/* ------------------------------------------------------------------ *
 * Config (same conventions as the other aikit tools)
 * ------------------------------------------------------------------ */
/**
 * Query-selector helper bound to document (or a root element).
 * @param {string} s - CSS selector
 * @param {Element} [r] - root to search within
 * @returns {Element|null} first match
 */
const $=(s,r)=>(r||document).querySelector(s);
/**
 * querySelectorAll helper returning a plain array.
 * @param {string} s - CSS selector
 * @param {Element} [r] - root to search within
 * @returns {Element[]} all matches
 */
const $$=(s,r)=>Array.from((r||document).querySelectorAll(s));
/**
 * HTML-escape a value for safe innerHTML insertion.
 * @param {*} s - value to escape
 * @returns {string} escaped string
 */
const esc=s=>String(s==null?'':s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
/**
 * Promise resolving after ms milliseconds.
 * @param {number} ms - delay
 * @returns {Promise<void>}
 */
const sleep=ms=>new Promise(r=>setTimeout(r,ms));

const LS_KEY='ninemensmorris-ai';
const DEFAULT_CFG={baseUrl:'',apiKey:'',model:'',temperature:0.2};
const S={cfg:Object.assign({},DEFAULT_CFG)};

/**
 * Persist S.cfg to localStorage (best effort; storage may be unavailable).
 */
function saveCfg(){ try{ localStorage.setItem(LS_KEY,JSON.stringify({cfg:S.cfg})); }catch(e){} }
/**
 * Load the saved config from localStorage into S.cfg, merged over defaults.
 */
function loadCfg(){
  let d=null;
  try{ d=JSON.parse(localStorage.getItem(LS_KEY)||'null'); }catch(e){ d=null; }
  if(d && d.cfg) S.cfg=Object.assign({},DEFAULT_CFG,d.cfg);
}
/**
 * Whether an AI endpoint is usable: base URL and model set, plus a key —
 * unless the host looks self-hosted (non api.openai.com).
 * @returns {boolean}
 */
function modelReady(){
  const c=S.cfg;
  /* apiKey is only mandatory for api.openai.com; self-hosted gateways may be open. */
  if(!String(c.baseUrl||'').trim() || !String(c.model||'').trim()) return false;
  if(c.apiKey && c.apiKey.trim()) return true;
  return !/api\.openai\.com/i.test(c.baseUrl);
}
/**
 * Normalize a base URL to the full chat-completions endpoint URL.
 * @param {string} raw - user-entered base URL
 * @returns {string} endpoint URL, or '' when empty
 */
function resolveEndpoint(raw){
  let u=String(raw||'').trim().replace(/\s+/g,'');
  if(!u) return '';
  u=u.replace(/\/+$/,'');
  if(/\/chat\/completions$/i.test(u)) return u;
  if(/\/v\d+[a-z0-9]*$/i.test(u)) return u+'/chat/completions';
  return u+'/v1/chat/completions';
}
/**
 * /models URL for the configured endpoint (powers the model picker).
 * @returns {string}
 */
function modelsEndpoint(){ return resolveEndpoint(S.cfg.baseUrl).replace(/\/chat\/completions$/i,'')+'/models'; }
/**
 * Request headers for the endpoint, adding Bearer auth when a key is set.
 * @param {object} cfg - config with apiKey
 * @returns {object} headers
 */
function authHeaders(cfg){
  const h={'Content-Type':'application/json'};
  if(cfg.apiKey && cfg.apiKey.trim()) h.Authorization='Bearer '+cfg.apiKey.trim();
  return h;
}
/* fetch rejects with TypeError on network failure and AbortError on timeout —
   map both to friendly messages before the generic fallback. */
/**
 * Map a fetch/chat error to a localized user-facing message.
 * @param {*} err - thrown error
 * @returns {string} localized message
 */
function describeFetchError(err){
  if(err && err.name==='AbortError') return t('err.timeout');
  if(err && err.status) return err.message;
  if(err instanceof TypeError) return t('err.unreachable');
  return (err && err.message) || t('err.generic');
}

/**
 * POST a chat-completions request and return the assistant text.
 * @param {Array} messages - chat messages [{role,content}]
 * @param {object} [opts] - options
 * @param {number} [opts.temperature] - overrides configured temperature
 * @param {number} [opts.maxTokens] - max_tokens (default 200)
 * @returns {Promise<string>} assistant reply text
 * @throws {Error} localized message on transport/API/parse failure
 */
async function chat(messages,opts){
  opts=opts||{};
  const url=resolveEndpoint(S.cfg.baseUrl);
  if(!url) throw new Error(t('err.noEndpoint'));
  const body={
    model:S.cfg.model,
    messages:messages,
    temperature: opts.temperature!=null ? opts.temperature : Number(S.cfg.temperature),
    max_tokens: opts.maxTokens || 200,
    stream:false
  };
  const ctrl=typeof AbortController!=='undefined' ? new AbortController() : null;
  const timer=ctrl ? setTimeout(function(){ ctrl.abort(); },25000) : null;
  let res;
  try{
    res=await fetch(url,{method:'POST',headers:authHeaders(S.cfg),body:JSON.stringify(body),signal:ctrl?ctrl.signal:undefined});
  }catch(err){
    if(timer) clearTimeout(timer);
    throw new Error(describeFetchError(err));
  }
  if(timer) clearTimeout(timer);
  if(!res.ok){
    let detail='';
    try{
      const txt=await res.text();
      try{
        const j=JSON.parse(txt);
        detail=(j && j.error && (j.error.message||j.error)) || j.message || '';
      }catch(e2){ detail=txt; }
    }catch(e3){}
    const err=new Error(t('err.requestFailed',{status:res.status})+(detail?': '+String(detail).slice(0,240):''));
    err.status=res.status;
    throw err;
  }
  let data;
  try{ data=await res.json(); }
  catch(e4){ throw new Error(t('err.notJson')); }
  const msg=data && data.choices && data.choices[0] && data.choices[0].message;
  let content=msg ? msg.content : '';
  if(Array.isArray(content)) content=content.map(c=>(c && (c.text||c.content)) || '').join('');
  content=String(content||'').trim();
  if(!content) throw new Error(t('err.emptyReply'));
  return content;
}

/* ------------------------------------------------------------------ *
 * Game state
 * ------------------------------------------------------------------ */
let G={
  st:newState(),
  phase:'start',       /* start | place | move | remove | over */
  started:false,
  you:'ember',         /* the human's colour: ember | tide */
  first:'you',         /* who places first: you | ai */
  selected:-1,
  last:-1,             /* last point touched, for the marker */
  winLine:-1,
  note:'',
  thought:'',
  history:[]           /* snapshots of the human's turn starts */
};
let aiTimer=null;

/**
 * UI phase name for a state: 'over' | 'remove' | 'place' | 'move'.
 * @param {object} st - state
 * @returns {string} phase name
 */
function phaseOf(st){
  if(st.winner) return 'over';
  if(st.removing) return 'remove';
  return st.hand[st.turn]>0?'place':'move';
}

/* ------------------------------------------------------------------ *
 * Board rendering
 * ------------------------------------------------------------------ */
/**
 * 'x,y' coordinate string of a point for SVG polyline points.
 * @param {number} i - point index
 * @returns {string}
 */
function svgPoint(i){ return POINTS[i].join(','); }

/**
 * Rebuild the SVG board markup: mill lines, points, pieces, and the
 * selection / slide-target / capture rings for the current phase.
 */
function renderBoard(){
  const st=G.st;
  const parts=[];
  for(let k=0;k<LINES.length;k++){
    const l=LINES[k];
    const cls='bLine'+(k===G.winLine?' millWin':'');
    parts.push('<polyline class="'+cls+'" points="'+l.map(svgPoint).join(' ')+'" fill="none"/>');
  }
  const removal=G.phase==='remove' && st.turn===P;
  const takeable={};
  if(removal) captureTargets(st.pts,P).forEach(function(p){ takeable[p]=1; });
  for(let i=0;i<24;i++){
    const v=st.pts[i];
    const pt=POINTS[i];
    let cls='node';
    parts.push('<g data-id="'+i+'" tabindex="0" role="button" aria-label="'
      +esc(t('point.aria',{point:pointName(i),piece:v===P?t('piece.you'):(v===A?t('piece.ai'):t('piece.empty'))}))+'">'
      +'<circle class="hit" cx="'+pt[0]+'" cy="'+pt[1]+'" r="0.38"/>');
    if(v===P||v===A){
      parts.push('<circle class="'+(v===P?'p1c':'p2c')+'" cx="'+pt[0]+'" cy="'+pt[1]+'" r="0.195"/>');
    }else{
      parts.push('<circle class="bDot" cx="'+pt[0]+'" cy="'+pt[1]+'" r="0.055"/>');
    }
    if(i===G.last) parts.push('<circle class="ringLast" cx="'+pt[0]+'" cy="'+pt[1]+'" r="0.235"/>');
    if(i===G.selected) parts.push('<circle class="ringSel" cx="'+pt[0]+'" cy="'+pt[1]+'" r="0.255"/>');
    if(G.selected>=0 && v===0 && slideTargets(st,P,G.selected).indexOf(i)>=0){
      parts.push('<circle class="ringTgt" cx="'+pt[0]+'" cy="'+pt[1]+'" r="0.115"/>');
    }
    if(removal && takeable[i]) parts.push('<circle class="ringTake" cx="'+pt[0]+'" cy="'+pt[1]+'" r="0.245"/>');
    parts.push('</g>');
  }
  $('#board').innerHTML=parts.join('');
  $('#board').classList.toggle('waiting', G.phase!=='place'&&G.phase!=='move'&&G.phase!=='remove');
}

/**
 * Contextual hint line for the current phase.
 * @returns {string} localized hint
 */
function hintText(){
  if(G.phase==='start') return t('hint.pickColour');
  if(G.phase==='over') return t('hint.over');
  if(G.phase==='remove') return t('hint.remove');
  if(G.phase==='place') return t('hint.place');
  if(G.selected>=0) return t('hint.slide');
  return t('hint.select');
}

/**
 * Status sub-label: 'placing' while pieces remain in hand, else 'sliding'.
 * @returns {string} localized label
 */
function phaseSub(){
  return (G.phase==='place'||G.st.hand[G.st.turn]>0)?t('status.placing'):t('status.sliding');
}

/**
 * Update the header status chip, piece counters, thought line, board meta
 * and undo-button state.
 */
function renderStatus(){
  const st=G.st;
  const dot=$('#turnDot'), chip=$('#turnChip'), sub=$('#turnSub');
  const youOn=countOn(st.pts,P), aiOn=countOn(st.pts,A);
  $('#youBoard').textContent=youOn;
  $('#aiBoard').textContent=aiOn;
  $('#youHand').textContent=t('score.inHand',{n:st.hand[P]})+' · '+t('score.mills',{n:millCount(st.pts,P),s:millCount(st.pts,P)===1?'':'s'});
  $('#aiHand').textContent=t('score.inHand',{n:st.hand[A]})+' · '+t('score.mills',{n:millCount(st.pts,A),s:millCount(st.pts,A)===1?'':'s'});
  $('#boardHint').textContent=hintText();

  if(G.phase==='start'){
    chip.textContent=t('status.ready');
    sub.textContent=t('status.chooseSide');
    dot.className='turnDot';
  }else if(G.phase==='over'){
    const won=st.winner===P;
    chip.textContent=st.winner===0?t('status.draw'):(won?t('status.youWin'):t('status.aiWin'));
    sub.textContent=st.winner===0?t('status.subDraw'):t('status.subSettled');
    dot.className='turnDot '+(st.winner===0?'':(won?'done':'bad'));
  }else if(G.phase==='remove'){
    chip.textContent=t('status.removePiece');
    sub.textContent=t('status.millComplete');
    dot.className='turnDot you';
  }else if(st.turn===P){
    chip.textContent=t('status.yourMove');
    sub.textContent=phaseSub();
    dot.className='turnDot you';
  }else{
    chip.textContent=t('status.aiThinking');
    sub.textContent=phaseSub();
    dot.className='turnDot ai thinking';
  }

  const thought=$('#thought');
  if(G.note){ thought.hidden=false; thought.innerHTML='<b>AI</b>'+esc(G.note); }
  else if(G.thought){ thought.hidden=false; thought.innerHTML='<b>AI</b>'+esc(G.thought); }
  else{ thought.hidden=true; thought.textContent=''; }

  $('#boardMeta').textContent=G.phase==='over'?t('boardMeta.settled'):(G.phase==='place'?t('boardMeta.place'):t('boardMeta.slide'));
  $('#undoBtn').disabled=G.history.length<2 && G.phase!=='remove';
}

/**
 * Re-render the board and the status panel together.
 */
function render(){
  renderBoard();
  renderStatus();
}

/* ------------------------------------------------------------------ *
 * Turns
 * ------------------------------------------------------------------ */
/**
 * Serialize the current state for the undo history.
 * @returns {string} JSON snapshot
 */
function snapshot(){
  return JSON.stringify({pts:G.st.pts,hand:G.st.hand,turn:G.st.turn,removing:G.st.removing,winner:G.st.winner,quiet:G.st.quiet});
}
/**
 * Restore a JSON snapshot into G.st and reset UI markers/phase.
 * @param {string} json - snapshot from snapshot()
 */
function restore(json){
  const d=JSON.parse(json);
  G.st={pts:d.pts.slice(),hand:d.hand.slice(),turn:d.turn,removing:d.removing,winner:d.winner,quiet:d.quiet};
  G.selected=-1;
  G.winLine=-1;
  G.note='';
  G.thought='';
  G.phase=phaseOf(G.st);
}

/* History stores a snapshot at the start of each human turn, so a normal undo
   restores the state before the human's last move (and the AI's reply). */
/**
 * Hand control to the human: snapshot for undo, set turn/phase, render,
 * and end the game early if it is already decided.
 */
function beginHumanTurn(){
  G.st.turn=P;
  G.selected=-1;
  G.phase=phaseOf(G.st);
  if(G.phase!=='over') G.history.push(snapshot());
  render();
  finishIfOver();
}

/**
 * Handle a click/key on board point i during the human's turn: place,
 * select/slide, or mill capture, with toast feedback on illegal input.
 * @param {number} i - point index
 */
function humanPoint(i){
  const st=G.st;
  if(G.phase==='start' || G.phase==='over' || st.turn!==P) return;
  if(G.phase==='place'){
    if(st.pts[i]){ toast(t('toast.taken')); return; }
    const moves=baseMoves(st).filter(function(m){ return m.type==='place'&&m.to===i; });
    if(!moves.length) return;
    afterHumanBase(moves[0]);
    return;
  }
  if(G.phase==='move'){
    if(st.pts[i]===P){
      G.selected=(G.selected===i?-1:i);
      render();
      return;
    }
    if(!st.pts[i] && G.selected>=0){
      const move={type:'move',from:G.selected,to:i};
      const legal=baseMoves(st).some(function(m){ return sameMove(m,move); });
      if(!legal){ toast(t('toast.notSlide')); return; }
      afterHumanBase(move);
      return;
    }
    if(st.pts[i]===A){ toast(t('toast.aiPiece')); return; }
    toast(t('toast.pickOwn'));
    return;
  }
  /* A mill may only capture pieces outside mills; captureTargets enforces that,
     so rejecting anything else here is a UX guard. */
  if(G.phase==='remove'){
    if(st.pts[i]!==A){ toast(t('toast.removeAI')); return; }
    if(captureTargets(st.pts,P).indexOf(i)<0){ toast(t('toast.inMill')); return; }
    takePiece(i,P);
  }
}

/**
 * Apply the human's placement/slide, then route to the capture phase,
 * the AI turn, or the end of the game.
 * @param {object} move - {type,to,from?}
 */
function afterHumanBase(move){
  const st=G.st;
  G.last=move.to;
  G.st=applyBase(st,move);
  if(G.st.removing){ G.phase='remove'; G.selected=-1; render(); toast(t('toast.mill')); return; }
  G.phase=phaseOf(G.st);
  render();
  if(finishIfOver()) return;
  beginAITurn();
}

/**
 * Apply a mill capture by `who`, then hand over to the next side.
 * @param {number} point - captured point index
 * @param {number} who - capturing side (P or A)
 */
function takePiece(point,who){
  const st=G.st;
  G.st=applyCapture(st,point);
  G.last=point;
  G.phase=phaseOf(G.st);
  G.selected=-1;
  render();
  if(finishIfOver()) return;
  if(who===P) beginAITurn(); else beginHumanTurn();
}

/**
 * Detect stuck/draw/win after a move and show the end dialog.
 * @returns {boolean} true when the game has ended
 */
function finishIfOver(){
  const st=G.st;
  /* Stuck = side to move has no legal move and hasn't won → opponent wins. */
  const stuck=!st.winner && !st.removing && baseMoves(st).length===0;
  if(stuck) st.winner=3-st.turn;
  if(st.winner){
    endGame(st.winner, stuck?'stuck':'pieces');
    return true;
  }
  if(st.turn===P && st.quiet>=DRAW_PLIES){
    endGame(0,'draw');
    return true;
  }
  return false;
}

/**
 * Hand control to the AI: set turn/phase, render, and schedule aiTurn
 * after a short delay so the UI can paint 'AI thinking'.
 */
function beginAITurn(){
  G.st.turn=A;
  G.selected=-1;
  G.phase=phaseOf(G.st);
  render();
  clearTimeout(aiTimer);
  aiTimer=setTimeout(function(){ aiTurn(); },420);
}

/**
 * Run one AI turn: pick a mill capture by heuristic, else ask the model
 * (when configured) or fall back to the local search; apply the move.
 * @returns {Promise<void>}
 */
async function aiTurn(){
  if(G.phase==='over'||G.st.turn!==A) return;
  const st=G.st;

  if(G.phase==='remove'){
    await sleep(320);
    const targets=captureTargets(G.st.pts,A);
    if(!targets.length) return;
    /* prefer taking a piece that sits in a strong spot: most own mills, then freedom */
    let best=targets[0], bestScore=-Infinity;
    targets.forEach(function(p){
      const c=clone(G.st);
      c.pts[p]=0;
      /* Score the position after the capture as seen by the human (P): the
         more mills/mobility they have, the better the capture was. */
      const score=millCount(c.pts,P)*10+mobilePieceCount({pts:c.pts,hand:[0,0,0]},P);
      if(score>bestScore){ bestScore=score; best=p; }
    });
    G.note=t('note.take',{point:pointName(best)});
    takePiece(best,A);
    return;
  }

  let move=null, note='';

  if(modelReady()){
    try{
      const res=await requestModelMove();
      if(res){ move=res.move; note=res.thought||''; }
      else{
        G.note=t('note.modelNoMove');
        toast(t('toast.modelIllegal'));
      }
    }catch(err){
      G.note=t('note.endpointError',{err:describeFetchError(err)});
      toast(t('toast.endpointFail',{err:describeFetchError(err)}));
    }
  }

  if(!move){
    if(!G.note) G.note=t('note.searching');
    renderStatus();
    await sleep(20);
    move=chooseMove(G.st,6,320);
  }
  await sleep(260);
  if(!move || !baseMoves(G.st).some(function(m){ return sameMove(m,move); })){
    move=baseMoves(G.st)[0]||null;
  }
  if(!move){ endGame(P,'stuck'); return; }

  G.last=move.to;
  G.st=applyBase(G.st,move);
  G.thought=note||G.thought;
  G.note='';
  G.phase=phaseOf(G.st);
  render();
  if(finishIfOver()) return;
  if(G.phase==='remove'){ aiTurn(); return; }
  beginHumanTurn();
}

/**
 * Show the end-of-game dialog with the headline/body matching the result.
 * @param {number} wonBy - P, A, or 0 for a draw
 * @param {string} reason - 'pieces' | 'stuck' | 'draw'
 */
function endGame(wonBy,reason){
  const st=G.st;
  G.phase='over';
  if(wonBy===P||wonBy===A) st.winner=wonBy; else st.winner=0;
  const lines=(wonBy===P||wonBy===A)?millsOf(st.pts,wonBy):[];
  G.winLine=lines.length?lines[0]:-1;
  render();
  const youOn=countOn(st.pts,P), aiOn=countOn(st.pts,A);
  const stuck=reason==='stuck';
  const youWon=wonBy===P;
  const loser=youWon?aiOn:youOn;
  const winnerOn=youWon?youOn:aiOn;
  $('#endKicker').textContent=wonBy===0?t('end.kickerDraw'):(stuck?t('end.kickerStuck'):t('end.kickerPieces'));
  $('#endHeadline').textContent=wonBy===0?t('end.draw'):(youWon?t('end.youWin'):t('end.aiWin'));
  $('#endBody').textContent=wonBy===0
    ? t('end.bodyDraw')
    : (stuck
      ? (youWon?t('end.bodyStuckYou',{ai:aiOn,you:youOn}):t('end.bodyStuckAI',{ai:aiOn,you:youOn}))
      : (youWon?t('end.bodyPiecesYou',{loser:loser,winner:winnerOn}):t('end.bodyPiecesAI',{loser:loser,winner:winnerOn})));
  $('#endHint').textContent=wonBy===0?t('end.hintDraw'):(youWon?t('end.hintWin'):t('end.hintLose'));
  $('#endDialog').hidden=false;
  $('#endClose').focus();
}

/**
 * Undo one human+AI move pair (or just the pending mill capture).
 */
function undo(){
  clearTimeout(aiTimer);
  if(G.phase==='remove'){
    /* step back to the start of this turn: the mill never happened */
    const snap=G.history.pop();
    if(snap){ restore(snap); render(); toast(t('toast.millBack')); return; }
  }
  if(G.history.length<2){ toast(t('toast.nothingUndo')); return; }
  G.history.pop();
  const prev=G.history[G.history.length-1];
  restore(prev);
  $('#endDialog').hidden=true;
  G.phase=phaseOf(G.st);
  render();
  toast(t('toast.pairBack'));
}

/**
 * Mark the pressed button in a pick row (colour / first-player).
 * @param {string} rowSel - CSS selector of the button row
 * @param {Element} btn - the pressed button
 */
function setPick(rowSel,btn){
  $$(rowSel+' .pickBtn').forEach(function(b){ b.setAttribute('aria-pressed', b===btn?'true':'false'); });
}

/**
 * Reset all game state and show the start overlay (colour/first pickers).
 */
function showStart(){
  clearTimeout(aiTimer);
  G.st=newState();
  G.started=false;
  G.phase='start';
  G.selected=-1;
  G.last=-1;
  G.winLine=-1;
  G.note='';
  G.thought='';
  G.history=[];
  $('#endDialog').hidden=true;
  $('#startOverlay').hidden=false;
  setPick('#colourRow', $('#colourRow [data-colour="'+G.you+'"]'));
  setPick('#firstRow', $('#firstRow [data-first="'+G.first+'"]'));
  document.body.classList.toggle('tide', G.you==='tide');
  render();
  $('#startBtn').focus();
}

/**
 * Read the picker state and begin the game with the chosen colour and
 * first player.
 */
function startGame(){
  const colour=$('#colourRow [aria-pressed="true"]');
  const first=$('#firstRow [aria-pressed="true"]');
  G.you=(colour && colour.dataset.colour)||'ember';
  G.first=(first && first.dataset.first)||'you';
  document.body.classList.toggle('tide', G.you==='tide');
  G.started=true;
  G.st.turn=G.first==='you'?P:A;
  G.history=[];
  $('#startOverlay').hidden=true;
  if(G.first==='you') beginHumanTurn(); else beginAITurn();
}

/* ------------------------------------------------------------------ *
 * Asking the model
 * ------------------------------------------------------------------ */
const AI_SYSTEM=[
  "You are the second player in a game of Nine Men's Morris.",
  'The board has 24 points named by column letter a-g and row number 1-7, on three nested squares.',
  'X is the human, O is you, . is empty. Nine pieces each; three in a line is a mill and removes an opponent piece.',
  'You place while you have pieces in hand, then slide one step along a line to an empty point (or anywhere with three pieces).',
  'Reply with one JSON object and nothing else: {"move":"<point or from-to>","thought":"<12 words at most>"}'
].join('\n');

/**
 * Build the user prompt for the model: ASCII board, piece lists, mills
 * and the legal-move list.
 * @returns {string} prompt text
 */
function aiPrompt(){
  const st=G.st;
  const legal=baseMoves(st);
  const sample=legal.map(moveText).join(', ');
  return [
    'The board (row 1 at the top; a-g are columns):',
    boardText(st),
    '',
    'YOUR PIECES: '+st.pts.map(function(v,i){ return v===A?pointName(i):null; }).filter(Boolean).join(' '),
    'HUMAN PIECES: '+st.pts.map(function(v,i){ return v===P?pointName(i):null; }).filter(Boolean).join(' '),
    'PIECES IN HAND — you: '+st.hand[A]+', human: '+st.hand[P],
    'YOUR MILLS: '+millsOf(st.pts,A).map(function(k){ return LINES[k].map(pointName).join('-'); }).join(', '),
    'LEGAL MOVES: '+sample+' ('+legal.length+' in total)',
    '',
    'Choose one legal move. Reply with JSON only: {"move":"<like d2 or d2-d3>","thought":"<12 words>"}'
  ].join('\n');
}

/**
 * Extract {move,thought} from a model reply, tolerating ``` fences and
 * surrounding prose by brace-matching the first JSON object.
 * @param {string} raw - raw model reply
 * @returns {object} {move:string, thought:string}
 */
function parseMoveReply(raw){
  const s=String(raw||'').replace(/```(?:json)?/gi,'');
  let obj=null;
  const start=s.indexOf('{');
  if(start>=0){
    let depth=0, end=-1;
    for(let i=start;i<s.length;i++){
      if(s[i]==='{') depth++;
      else if(s[i]==='}'){ depth--; if(!depth){ end=i; break; } }
    }
    if(end>start){ try{ obj=JSON.parse(s.slice(start,end+1)); }catch(e){ obj=null; } }
  }
  let move=obj && (obj.move!=null?obj.move:(obj.to!=null?(obj.from?obj.from+'-'+obj.to:obj.to):null));
  const thought=(obj && (obj.thought||obj.reason||obj.why))||'';
  if(move==null) move='';
  return {move:String(move),thought:String(thought).slice(0,160)};
}

/**
 * Ask the model for a legal move, re-asking up to 3 times when the reply
 * is refused; every candidate is validated against baseMoves.
 * @returns {Promise<object|null>} {move,thought} or null on repeated failure
 */
async function requestModelMove(){
  const msgs=[
    {role:'system',content:AI_SYSTEM+AI_LANG_NOTE},
    {role:'user',content:aiPrompt()}
  ];
  const legal=baseMoves(G.st);
  const example=legal.length?moveText(legal[0]):'d2';
  /* Up to 3 attempts; every candidate is validated against baseMoves so the
     model can only ever pick a legal move. */
  for(let attempt=1;attempt<=3;attempt++){
    const raw=await chat(msgs,{temperature:Number(S.cfg.temperature),maxTokens:140});
    const parsed=parseMoveReply(raw);
    const move=parseMoveText(parsed.move,legal);
    if(move) return {move:move,thought:parsed.thought};

    G.note=t('note.attempt',{n:attempt,move:String(parsed.move||'none').slice(0,14)});
    renderStatus();
    msgs.push({role:'assistant',content:String(raw).slice(0,300)});
    msgs.push({role:'user',content:'That move is not legal in this position and has been refused. Reply with one move from the legal list, such as '+example+'. JSON only.'});
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * Toast & settings
 * ------------------------------------------------------------------ */
let toastTimer=null;
/**
 * Hide the toast and cancel its auto-hide timer.
 */
function hideToast(){
  clearTimeout(toastTimer);
  $('#toast').classList.remove('show');
}

/**
 * Show a transient toast message.
 * @param {string} msg - message text
 * @param {number} [ms] - visible duration (default 2600)
 */
function toast(msg,ms){
  const el=$('#toast');
  el.textContent=msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer=setTimeout(function(){ el.classList.remove('show'); },ms||2600);
}

/**
 * Refresh the header pill, badges and connect/settings buttons to reflect
 * whether a model endpoint is configured.
 */
function syncAiLabels(){
  const ready=modelReady();
  const name=ready ? String(S.cfg.model||'AI') : t('status.local');
  $('#statusText').textContent=name;
  $('#statusPill').classList.toggle('on',ready);
  $('#statusPill').hidden=!ready;
  $('#settingsBtn').hidden=!ready;
  $('#connectBtn').hidden=ready;
  $('#aiBadge').textContent=ready?t('ai.badgeModel'):t('ai.badgeLocal');
  $('#aiLine').textContent=ready
    ? t('ai.lineModel',{name:name})
    : t('ai.lineLocal');
}

/**
 * Populate the AI settings sheet from S.cfg and show it.
 */
function openSettings(){
  $('#cfgUrl').value=S.cfg.baseUrl||'';
  $('#cfgKey').value=S.cfg.apiKey||'';
  $('#cfgModel').value=S.cfg.model||'';
  $('#cfgTemp').value=String(S.cfg.temperature);
  $('#cfgTempVal').textContent=Number(S.cfg.temperature).toFixed(2);
  $('#cfgResolved').textContent=resolveEndpoint(S.cfg.baseUrl)||'—';
  $('#testResult').textContent='';
  $('#testResult').className='testResult';
  $('#modelChips').hidden=true;
  $('#modelChips').innerHTML='';
  $('#cfgKey').type='password';
  $('#toggleKey').textContent=t('settings.show');
  $('#settingsSheet').hidden=false;
}
/**
 * Hide the AI settings sheet.
 */
function closeSettings(){ $('#settingsSheet').hidden=true; }

/**
 * Read the settings form into S.cfg, persist it, refresh labels and close.
 */
function saveSettings(){
  S.cfg={
    baseUrl:$('#cfgUrl').value.trim()||DEFAULT_CFG.baseUrl,
    apiKey:$('#cfgKey').value,
    model:$('#cfgModel').value.trim()||DEFAULT_CFG.model,
    temperature:Number($('#cfgTemp').value)
  };
  saveCfg();
  syncAiLabels();
  closeSettings();
  toast(modelReady() ? t('toast.savedAI',{model:S.cfg.model}) : t('toast.savedLocal'));
}

/**
 * Send a one-word ping to the endpoint typed in the form (without
 * committing it to S.cfg) and report the result.
 * @returns {Promise<void>}
 */
async function testConnection(){
  const btn=$('#testConn'), out=$('#testResult');
  const cfg={baseUrl:$('#cfgUrl').value.trim(),apiKey:$('#cfgKey').value,model:$('#cfgModel').value.trim(),temperature:0.2};
  if(!cfg.baseUrl || !cfg.model){
    out.textContent=t('settings.testNeedBoth');
    out.className='testResult bad';
    return;
  }
  const prev=Object.assign({},S.cfg);
  S.cfg=cfg;
  btn.disabled=true;
  out.textContent=t('settings.testing');
  out.className='testResult';
  try{
    await chat([{role:'user',content:'Reply with the single word: ready'}],{maxTokens:12,temperature:0});
    out.textContent=t('settings.connected');
    out.className='testResult ok';
  }catch(err){
    out.textContent=describeFetchError(err);
    out.className='testResult bad';
  }finally{
    S.cfg=prev;
    btn.disabled=false;
  }
}

/**
 * Query the endpoint's /models list and render the returned ids as
 * clickable chips in the settings form.
 * @returns {Promise<void>}
 */
async function fetchModels(){
  const btn=$('#fetchModels'), box=$('#modelChips');
  btn.disabled=true;
  try{
    const res=await fetch(modelsEndpoint(),{headers:authHeaders(S.cfg)});
    if(!res.ok) throw new Error(t('err.requestFailed',{status:res.status}));
    const data=await res.json();
    const ids=(data && data.data ? data.data : []).map(function(m){ return m && m.id; }).filter(Boolean).slice(0,60);
    if(!ids.length){ toast(t('toast.noModels')); return; }
    box.innerHTML=ids.map(function(id){ return '<button type="button" data-model="'+esc(id)+'">'+esc(id)+'</button>'; }).join('');
    box.hidden=false;
    $$('#modelChips button').forEach(function(b){ b.onclick=function(){ $('#cfgModel').value=b.dataset.model; }; });
  }catch(err){
    toast(describeFetchError(err));
  }finally{
    btn.disabled=false;
  }
}

/* ------------------------------------------------------------------ *
 * Wiring & boot
 * ------------------------------------------------------------------ */
/**
 * Attach all DOM event listeners (board, keyboard, settings, dialogs,
 * language menu, share, contact form).
 */
function wire(){
  $('#settingsBtn').onclick=openSettings;
  $('#connectBtn').onclick=openSettings;
  $('#statusPill').onclick=openSettings;
  $('#aiSettingsBtn').onclick=openSettings;
  $('#newBtn').onclick=showStart;
  $('#undoBtn').onclick=undo;
  $('#startBtn').onclick=startGame;
  $$('#colourRow .pickBtn').forEach(function(b){
    b.onclick=function(){ setPick('#colourRow',b); };
  });
  $$('#firstRow .pickBtn').forEach(function(b){
    b.onclick=function(){ setPick('#firstRow',b); };
  });

  $('#board').addEventListener('click',function(ev){
    const g=ev.target.closest('[data-id]');
    if(!g) return;
    humanPoint(Number(g.dataset.id));
  });
  $('#board').addEventListener('keydown',function(ev){
    if(ev.key!=='Enter'&&ev.key!==' ') return;
    const g=ev.target.closest('[data-id]');
    if(!g) return;
    ev.preventDefault();
    humanPoint(Number(g.dataset.id));
  });

  document.addEventListener('keydown',function(ev){
    if(ev.key==='Escape'){
      if(!$('#settingsSheet').hidden){ closeSettings(); return; }
      if(!$('#endDialog').hidden){ $('#endDialog').hidden=true; }
      return;
    }
    const tag=(ev.target && ev.target.tagName)||'';
    if(tag==='INPUT'||tag==='TEXTAREA'||tag==='SELECT') return;
    if(!$('#settingsSheet').hidden || !$('#endDialog').hidden) return;
    if(ev.key==='u'||ev.key==='U'){ undo(); ev.preventDefault(); }
  });

  $$('[data-close-settings]').forEach(function(b){ b.onclick=closeSettings; });
  $('#settingsForm').addEventListener('submit',function(ev){ ev.preventDefault(); saveSettings(); });
  $('#toggleKey').onclick=function(){
    const k=$('#cfgKey');
    k.type = k.type==='password' ? 'text' : 'password';
    $('#toggleKey').textContent = k.type==='password' ? t('settings.show') : t('settings.hide');
  };
  $('#cfgTemp').oninput=function(){ $('#cfgTempVal').textContent=Number($('#cfgTemp').value).toFixed(2); };
  $('#cfgUrl').oninput=function(){ $('#cfgResolved').textContent=resolveEndpoint($('#cfgUrl').value)||'—'; };
  $('#testConn').onclick=testConnection;
  $('#fetchModels').onclick=fetchModels;
  $('#endClose').onclick=function(){ $('#endDialog').hidden=true; };
  $('#endNew').onclick=function(){ $('#endDialog').hidden=true; showStart(); };
  $$('[data-close-end]').forEach(function(b){ b.onclick=function(){ $('#endDialog').hidden=true; }; });

  /* ---------- Language selector ---------- */
  // Each language is a separate HTML file; picking one navigates to it.
  const langSelect = document.getElementById('langSelect');
  if (langSelect) {
    const langBtn = langSelect.querySelector('.lang-btn');
    const langMenu = langSelect.querySelector('.lang-menu');
    const langItems = [...langMenu.querySelectorAll('li')];
    const langFull = langBtn.querySelector('.lang-full');
    const langCode = langBtn.querySelector('.lang-code');
    const curFile = location.pathname.split('/').pop() || 'index.html';
    /**
     * Highlight the language-menu item matching the current page file.
     */
    const markLang = () => {
      langItems.forEach(li => {
        const on = li.dataset.value === curFile;
        li.setAttribute('aria-selected', on ? 'true' : 'false');
        if (on) { langFull.textContent = li.dataset.full; langCode.textContent = li.dataset.code; }
      });
    };
    /**
     * Close the language dropdown and reset its aria-expanded state.
     */
    const closeLang = () => { langMenu.hidden = true; langBtn.setAttribute('aria-expanded', 'false'); };
    markLang();
    langBtn.addEventListener('click', e => {
      e.stopPropagation();
      const open = langMenu.hidden;
      langMenu.hidden = !open;
      langBtn.setAttribute('aria-expanded', String(open));
    });
    langItems.forEach(li => li.addEventListener('click', () => { location.href = li.dataset.value; }));
    document.addEventListener('click', e => { if (!langSelect.contains(e.target)) closeLang(); });
    document.addEventListener('keydown', e => { if (e.key === 'Escape') closeLang(); });
  }

  /* ---------- Share ---------- */
  /**
   * Share the page via the Web Share API, falling back to clipboard copy.
   * @returns {Promise<void>}
   */
  const sharePage = async () => {
    const data = { title: document.title, url: location.href };
    try {
      if (navigator.share) { await navigator.share(data); }
      else {
        await navigator.clipboard.writeText(location.href);
        toast(t('nav.copied'));
      }
    } catch (e) {}
  };
  const shareBtn = document.getElementById('shareBtn');
  if (shareBtn) shareBtn.addEventListener('click', sharePage);
  const footShare = document.getElementById('footShare');
  if (footShare) footShare.addEventListener('click', sharePage);

  /* ---------- Contact dialog ---------- */
  const contactSheet = document.getElementById('contactSheet');
  const contactForm = document.getElementById('contactForm');
  const contactStatus = document.getElementById('contactStatus');
  const cfSend = document.getElementById('cfSend');
  /**
   * Hide the contact dialog.
   */
  const closeContact = () => { if (contactSheet) contactSheet.hidden = true; };
  document.querySelectorAll('[data-contact-open]').forEach(btn => btn.addEventListener('click', () => {
    if (!contactSheet) return;
    contactStatus.hidden = true; contactStatus.textContent = '';
    contactStatus.className = 'cStatus';
    contactSheet.hidden = false;
    const n = document.getElementById('cfName'); if (n) n.focus();
  }));
  document.querySelectorAll('[data-close-contact]').forEach(el => el.addEventListener('click', closeContact));
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && contactSheet && !contactSheet.hidden) closeContact(); });

  if (contactForm) contactForm.addEventListener('submit', async ev => {
    ev.preventDefault();
    if (cfSend.disabled) return;
    /**
     * Show a validation/result message inside the contact dialog.
     * @param {string} msg - message text
     * @param {boolean} ok - true for success styling, false for error
     */
    const status = (msg, ok) => {
      contactStatus.hidden = false;
      contactStatus.textContent = msg;
      contactStatus.className = 'cStatus ' + (ok ? 'ok' : 'err');
    };
    const name = document.getElementById('cfName').value.trim();
    const email = document.getElementById('cfEmail').value.trim();
    const message = document.getElementById('cfMessage').value.trim();
    if (!name) { status(t('contact.errName'), false); return; }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { status(t('contact.errEmail'), false); return; }
    if (message.length < 10) { status(t('contact.errMessage'), false); return; }
    cfSend.disabled = true;
    const sendLabel = cfSend.querySelector('span');
    const oldLabel = sendLabel ? sendLabel.textContent : '';
    if (sendLabel) sendLabel.textContent = t('contact.sending');
    try {
      const body = new URLSearchParams({
        name, email, message,
        website: document.querySelector('#contactForm [name="website"]').value || ''
      });
      const res = await fetch('https://jctansg.alwaysdata.net/contact/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok) {
        contactForm.reset();
        status(t('contact.success'), true);
        setTimeout(closeContact, 2200);
      } else {
        status(t('contact.error'), false);
      }
    } catch (e) {
      status(t('contact.error'), false);
    } finally {
      cfSend.disabled = false;
      if (sendLabel) sendLabel.textContent = oldLabel;
    }
  });

}

loadCfg();
syncAiLabels();
wire();
showStart();

})();
