/* Colour undo: a burst of edits (dragging in the picker) is one step; undo walks back to unset. */
import { describe, expect, it } from 'vitest';
import { recordColor, undoColor } from '../src/app/themes';

describe('colour undo', () => {
  it('groups a burst of edits and undoes step by step', () => {
    recordColor('t:bg', undefined, 1000);
    recordColor('t:bg', '#111111', 1300); // same drag
    recordColor('t:bg', '#222222', 1600);
    recordColor('t:bg', '#333333', 5000); // a new edit
    expect(undoColor('t:bg')).toEqual({ value: '#333333' });
    expect(undoColor('t:bg')).toEqual({ value: undefined });
    expect(undoColor('t:bg')).toBeNull();
    expect(undoColor('t:text')).toBeNull();
  });
});
