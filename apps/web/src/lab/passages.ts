/* Calibration passages: short, self-contained, of similar difficulty, each with one
 * recall question about a detail and a last sentence to type back (dictation).
 * Original text written for this app. */

export interface Passage {
  id: string;
  text: string;
  question: string;
  options: [string, string, string, string];
  /** Index of the right option. */
  answer: number;
  /** The sentence typed back for dictation: the passage's last sentence. */
  dictation: string;
}

const P = (id: string, body: string, last: string, question: string, options: Passage['options'], answer: number): Passage =>
  ({ id, text: `${body} ${last}`, question, options, answer, dictation: last });

export const PASSAGES: Passage[] = [
  P('lighthouse', 'The old lighthouse on the northern cape was switched off in 1962, when a radio beacon took over its job. ' +
    'For years it stood empty, until a retired teacher bought it for the price of a used car and turned the keeper’s cottage into a small museum.',
  'Visitors still climb the spiral stairs to watch the ferries pass below.',
  'What replaced the lighthouse?', ['A radio beacon', 'A newer tower', 'A ferry service', 'A satellite system'], 0),
  P('bees', 'A honeybee colony keeps the centre of its nest at about thirty-five degrees all year. ' +
    'In winter the bees cluster tightly and shiver their flight muscles to make heat, taking turns on the cold outer layer.',
  'In summer they fan their wings and spread water drops to cool the comb.',
  'How do bees make heat in winter?', ['By shivering their flight muscles', 'By eating extra honey', 'By sealing the entrance with wax', 'By moving deeper underground'], 0),
  P('bread', 'Sourdough rises without packaged yeast because the starter is full of wild yeasts and bacteria. ' +
    'The bacteria make lactic and acetic acids, which give the bread its sour taste and help it keep for several days.',
  'A healthy starter doubles in size within a few hours of feeding.',
  'What gives sourdough its sour taste?', ['Acids made by bacteria', 'Vinegar added to the dough', 'A long baking time', 'Rye flour'], 0),
  P('glacier', 'The glacier at the head of the valley has retreated nearly two kilometres since the first survey was made. ' +
    'Researchers measure it each autumn by walking a line of painted stakes set into the ice, noting how far each one has moved.',
  'Last year the slowest stake moved only eleven metres downhill.',
  'How do the researchers track the glacier?', ['With a line of painted stakes', 'With aerial photographs only', 'By drilling ice cores', 'By counting meltwater streams'], 0),
  P('market', 'Every Saturday the car park behind the station becomes a market. ' +
    'By seven in the morning the fish sellers have set out their ice, and the baker from the next village arrives with a van full of rye loaves. ' +
    'Most stalls are gone by noon, and the cars return in the afternoon.',
  'The flower stall usually stays open the longest.',
  'Where is the market held?', ['In the car park behind the station', 'In the town square', 'Inside the old church hall', 'On the beach'], 0),
  P('octopus', 'An octopus has about five hundred million neurons, and most of them are in its arms rather than its head. ' +
    'Each arm can taste what it touches and decide on simple actions by itself, such as gripping a shell or pulling away from heat.',
  'The central brain mostly sets goals and leaves the details to the arms.',
  'Where are most of an octopus’s neurons?', ['In its arms', 'In its head', 'In its skin', 'In its eyes'], 0),
  P('canal', 'The canal was dug in the 1790s to carry coal from the hill mines to the river port. ' +
    'Horses walked the towpath pulling narrow boats, each carrying about thirty tons, a load that would have needed dozens of carts on the rough roads.',
  'Today the towpath is a popular route for cyclists and walkers.',
  'What did the canal first carry?', ['Coal', 'Timber', 'Grain', 'Passengers'], 0),
  P('sleep', 'In one sleep study, volunteers learned a list of word pairs in the evening and were tested the next morning. ' +
    'Those who slept a full night remembered about a fifth more than those kept awake, even when the tired group was allowed to nap before the test.',
  'The researchers think deep sleep helps move memories into long-term storage.',
  'When did the volunteers learn the word pairs?', ['In the evening', 'In the morning', 'At noon', 'During a nap'], 0),
  P('violin', 'A violin maker usually carves the top plate from spruce and the back from maple. ' +
    'Spruce is light and stiff along the grain, so it vibrates easily, while the harder maple reflects the sound and gives the instrument its strength.',
  'Some makers let the wood dry for twenty years before they use it.',
  'Which wood is usually used for the back of a violin?', ['Maple', 'Spruce', 'Ebony', 'Oak'], 0),
  P('tide', 'Twice a day the sea withdraws from the bay and leaves a causeway of wet sand to the island. ' +
    'For about four hours people can walk across, but the tide comes back faster than most visitors expect, and the warning bell rings well before it does.',
  'A tide table is posted on a board at each end of the path.',
  'How long can people usually walk across?', ['About four hours', 'About one hour', 'All afternoon', 'Only at night'], 0),
  P('rail', 'The mountain railway climbs nearly a thousand metres in under eight kilometres. ' +
    'Because the slope is too steep for wheels alone, a toothed rail runs between the tracks, and a cog wheel under the train grips it on the way up and holds it back on the way down.',
  'The trip from the valley to the summit takes about forty minutes.',
  'What lets the train climb the steep slope?', ['A cog wheel gripping a toothed rail', 'A cable pulling it from above', 'Extra engines at the back', 'Sand on the tracks'], 0),
  P('ink', 'Iron gall ink was the standard writing ink in Europe for more than a thousand years. ' +
    'It was made from oak galls, iron salts and gum, and it went on pale grey before darkening to a deep black as it dried in the air.',
  'Over centuries the acid in it can eat right through the paper.',
  'What were the main ingredients of iron gall ink?', ['Oak galls, iron salts and gum', 'Soot, oil and water', 'Berries, salt and vinegar', 'Squid ink and honey'], 0),
];

/** Shuffle the options so the right answer isn't always first (deterministic per passage id). */
export function shuffled(p: Passage): { options: string[]; answer: number } {
  let h = 0;
  for (const c of p.id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const order = [0, 1, 2, 3];
  for (let k = 3; k > 0; k--) { h = (h * 1103515245 + 12345) >>> 0; const j = h % (k + 1); [order[k], order[j]] = [order[j], order[k]]; }
  return { options: order.map((k) => p.options[k]), answer: order.indexOf(p.answer) };
}

/** Passages in a random order for one calibration run. */
export function passageOrder(): Passage[] {
  const a = [...PASSAGES];
  for (let k = a.length - 1; k > 0; k--) { const j = Math.floor(Math.random() * (k + 1)); [a[k], a[j]] = [a[j], a[k]]; }
  return a;
}
