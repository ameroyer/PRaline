// The PRaline mascot: Claude in an Octocat hood on a Tamagotchi-style egg,
// 32 by 32 pixels. praline_icon.png is this grid scaled up; the pane header
// draws it as SVG on the desktop and as an image in the terminal.

const PALETTE: Record<string, [number, number, number]> = {
  K: [59, 34, 25],
  S: [122, 70, 48],
  s: [150, 92, 64],
  L: [236, 224, 202],
  l: [214, 200, 176],
  H: [46, 30, 24],
  h: [78, 52, 40],
  O: [217, 119, 87],
  E: [20, 14, 12],
  P: [238, 160, 160],
  B: [246, 235, 221],
}

const GRID = [
  '...........KKKKKKKKKK...........',
  '.........KKssssssssssKK.........',
  '........KssSSSSSSSSSSssK........',
  '.......KsSSSSPPSSPPSSSSsK.......',
  '......KsSSSSPPPPPPPPSSSSsK......',
  '.....KsSSSSSSPPPPPPSSSSSSsK.....',
  '....KsSSSSSSSSPPPPSSSSSSSSsK....',
  '..KSSSSKKKKKKKKKKKKKKKKKKSSSSK..',
  '..KSSSKLLLLLLLLLLLLLLLLLLKSSSK..',
  '.KSSSSKLLLHLLLLLLLLLLHLLLKSSSSK.',
  '.KSSSSKLLLHHLLLLLLLLHHLLLKSSSSK.',
  '.KSSSSKLLLHHHHHHHHHHHHLLLKSSSSK.',
  '.KSSSSKLLHHhhhhhhhhhhHHLLKSSSSK.',
  '.KSSSSKLLHHOOOOOOOOOOHHLLKSSSSK.',
  'KSSSSSKLLHHOOEOOOOEOOHHLLKSSSSSK',
  'KSSSSSKLLHHOOEOOOOEOOHHLLKSSSSSK',
  'KSSSSSKLLHHOPOOOOOOPOHHLLKSSSSSK',
  'KSSSSSKLLOHHHHHHHHHHHHOLLKSSSSSK',
  'KSSSSSKLLLHHHHHHHHHHHHLLLKSSSSSK',
  'KSSSSSKLLLHHLHHLLHHLHHLLLKSSSSSK',
  'KSSSSSKLLHLHLLHLLHLLHLHLLKSSSSSK',
  '.KSSSSKllllllllllllllllllKSSSSK.',
  '.KSSSSSKKKKKKKKKKKKKKKKKKSSSSSK.',
  '.KSSSSSSSSSSSSSSSSSSSSSSSSSSSSK.',
  '..KSSSSSSKKSSSSKKSSSSKKSSSSSSK..',
  '..KSSSSSKBBKSSKBBKSSKBBKSSSSSK..',
  '...KSSSSSKKSSSSKKSSSSKKSSSSSK...',
  '...KSSSSSSSSSSSSSSSSSSSSSSSSK...',
  '....KSSSSSSSSSSSSSSSSSSSSSSK....',
  '.....KKSSSSSSSSSSSSSSSSSSKK.....',
  '.......KKKSSSSSSSSSSSSKKK.......',
  '..........KKKKKKKKKKKK..........',
]

// Asleep: the eyes become a closed line, one row down.
const SLEEPING = GRID.map((row, y) =>
  y === 14 ? row.replace(/E/g, 'O') : y === 15 ? row.replace(/OE/g, 'EE') : row,
)

export type Mood = 'awake' | 'asleep'
const sprite = (mood: Mood) => (mood === 'asleep' ? SLEEPING : GRID)

const hex = ([r, g, b]: [number, number, number]) =>
  '#' + [r, g, b].map(c => c.toString(16).padStart(2, '0')).join('')

// One rect per run of same-coloured pixels along a row.
export function logoSvg(mood: Mood): string {
  const rects: string[] = []
  sprite(mood).forEach((row, y) => {
    let x = 0
    while (x < row.length) {
      const c = row[x]!
      let end = x + 1
      while (end < row.length && row[end] === c) end++
      const p = PALETTE[c]
      if (p) rects.push(`<rect x="${x}" y="${y}" width="${end - x}" height="1" fill="${hex(p)}"/>`)
      x = end
    }
  })
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" shape-rendering="crispEdges">${rects.join('')}</svg>`
}

// The same pixels as base64 RGBA, transparent where the grid has none.
export function logoRgba(mood: Mood): string {
  let bytes = ''
  for (const row of sprite(mood))
    for (const c of row) {
      const p = PALETTE[c]
      bytes += p ? String.fromCharCode(p[0], p[1], p[2], 255) : '\0\0\0\0'
    }
  return btoa(bytes)
}

export const LOGO_SIZE = 32
