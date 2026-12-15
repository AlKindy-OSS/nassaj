import { act, cleanup, renderHook } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';

import { decideAutoSteer, useAutoSteerPrefix } from './useAutoSteerPrefix';

const fresh = (input = '', canSteer = false, hasAttachments = false) => ({
  prevInput: input, prevCanSteer: canSteer, prevHasAttachments: hasAttachments, optedOut: false,
});

describe('decideAutoSteer', () => {
  it('prefixes the first keystroke into an empty composer while steerable', () => {
    expect(decideAutoSteer(fresh('', true), 'h', true).nextInput).toBe('/steer h');
  });

  it('does not prefix when not steerable, when already prefixed, or for slash commands', () => {
    expect(decideAutoSteer(fresh('', false), 'h', false).nextInput).toBeNull();
    expect(decideAutoSteer(fresh('', true), '/steer ', true).nextInput).toBeNull();
    expect(decideAutoSteer(fresh('', true), '/', true).nextInput).toBeNull();
  });

  it('does not prefix an edit of a non-empty draft', () => {
    expect(decideAutoSteer(fresh('hi', true), 'hi!', true).nextInput).toBeNull();
  });

  it('prefixes an empty composer when the first content is an attachment', () => {
    expect(decideAutoSteer(fresh('', true), '', true, true).nextInput).toBe('/steer ');
    expect(decideAutoSteer(fresh('', false), '', false, true).nextInput).toBeNull();
    expect(decideAutoSteer(fresh('', true, true), 'h', true, true).nextInput).toBeNull();
  });

  it('strips the prefix when steering ends, and only then', () => {
    expect(decideAutoSteer(fresh('/steer go', true), '/steer go', false).nextInput).toBe('go');
    expect(decideAutoSteer(fresh('/steer go', false), '/steer go', false).nextInput).toBeNull();
  });
});

function setup(initialCanSteer: boolean) {
  return renderHook(
    ({ canSteer, hasAttachments }) => {
      const [input, setInput] = useState('');
      const textareaRef = { current: null };
      useAutoSteerPrefix({ input, setInput, canSteer, hasAttachments, textareaRef });
      return { input, setInput };
    },
    { initialProps: { canSteer: initialCanSteer, hasAttachments: false } },
  );
}

describe('useAutoSteerPrefix', () => {
  afterEach(cleanup);

  it('adds "/steer " on the first keystroke while the session is steerable', () => {
    const { result } = setup(true);
    act(() => result.current.setInput('h'));
    expect(result.current.input).toBe('/steer h');
    act(() => result.current.setInput('/steer hi'));
    expect(result.current.input).toBe('/steer hi');
  });

  it('does not re-add the prefix after the user deletes it from the same draft', () => {
    const { result } = setup(true);
    act(() => result.current.setInput('h'));
    act(() => result.current.setInput('h'));
    expect(result.current.input).toBe('h');
    act(() => result.current.setInput('hi'));
    expect(result.current.input).toBe('hi');
    act(() => result.current.setInput(''));
    act(() => result.current.setInput('x'));
    expect(result.current.input).toBe('/steer x');
  });

  it('strips the prefix when steering stops mid-draft, keeping the text', () => {
    const { result, rerender } = setup(true);
    act(() => result.current.setInput('f'));
    act(() => result.current.setInput('/steer fix it'));
    rerender({ canSteer: false, hasAttachments: false });
    expect(result.current.input).toBe('fix it');
  });

  it('adds "/steer " when an image is attached to an empty composer while steerable', () => {
    const { result, rerender } = setup(true);
    rerender({ canSteer: true, hasAttachments: true });
    expect(result.current.input).toBe('/steer ');
    act(() => result.current.setInput('/steer look'));
    expect(result.current.input).toBe('/steer look');
  });

  it('does not re-add the prefix when the user deletes it with only an image attached', () => {
    const { result, rerender } = setup(true);
    rerender({ canSteer: true, hasAttachments: true });
    act(() => result.current.setInput(''));
    expect(result.current.input).toBe('');
  });

  it('never touches the input when the session is not steerable', () => {
    const { result } = setup(false);
    act(() => result.current.setInput('h'));
    expect(result.current.input).toBe('h');
    act(() => result.current.setInput('/steer manual'));
    expect(result.current.input).toBe('/steer manual');
  });
});
