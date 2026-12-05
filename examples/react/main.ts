import { createElement as h, StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { AnimationPlayer } from '@riglf/player';
import { RiglfPlayer } from '@riglf/player/react';

const poster = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 320 240'%3E%3Crect x='60' y='96' width='190' height='28' fill='%23d9825b'/%3E%3C/svg%3E";
const events: string[] = [];
Object.assign(window, { reactExample: { events, player: null as AnimationPlayer | null } });

function App() {
  const [clip, setClip] = useState('Bend');
  const [mounted, setMounted] = useState(true);
  const [errors, setErrors] = useState<string[]>([]);
  return h('main', null,
    h('h1', null, '@riglf/player/react'),
    h('p', null,
      h('button', { id: 'clip', onClick: () => setClip(clip === 'Bend' ? 'Raise' : 'Bend') }, `Clip: ${clip}`),
      h('button', { id: 'unmount', onClick: () => setMounted(false) }, 'Unmount')),
    mounted ? h(RiglfPlayer, { src: '/.proof/arm.riglf.json', clip, poster, label: 'Weighted arm', style: { width: 480, height: 360 },
      onLoad: player => {
        (window as unknown as { reactExample: { player: AnimationPlayer } }).reactExample.player = player;
        player.on('loop', event => events.push(`loop ${event.clip}`));
      } }) : null,
    // A missing asset keeps showing its poster and reports the error.
    h(RiglfPlayer, { src: '/missing.riglf.json', poster, label: 'Missing animation', className: 'broken', style: { width: 160, height: 120 },
      onError: error => setErrors(list => [...list, error.message]) }),
    h('ul', { id: 'errors' }, errors.map(message => h('li', { key: message }, message))));
}
createRoot(document.getElementById('root')!).render(h(StrictMode, null, h(App)));
