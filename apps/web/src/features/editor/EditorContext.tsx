import { createContext, useContext, useMemo, useReducer, type Dispatch, type ReactNode } from "react";
import type { Room } from "@roomfit/schema";
import { createEditorState, editorReducer, type EditorAction, type EditorState } from "./store";

interface EditorContextValue {
  state: EditorState;
  dispatch: Dispatch<EditorAction>;
}

const EditorContext = createContext<EditorContextValue | null>(null);

/** Holds one room's editor state. Remount (change `key`) to load a different room. */
export function EditorProvider({ room, children }: { room: Room; children: ReactNode }) {
  const [state, dispatch] = useReducer(editorReducer, room, createEditorState);
  const value = useMemo(() => ({ state, dispatch }), [state]);
  return <EditorContext.Provider value={value}>{children}</EditorContext.Provider>;
}

export function useEditor(): EditorContextValue {
  const ctx = useContext(EditorContext);
  if (!ctx) throw new Error("useEditor must be used inside <EditorProvider>");
  return ctx;
}
