import htm from "htm"
import { Component, Fragment, cloneElement, createContext, createRef, h, isValidElement, render, toChildArray } from "preact"
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "preact/hooks"
import { Signal, batch, computed, effect, signal, untracked, useComputed, useSignal, useSignalEffect } from "@preact/signals"

// Preact 11 treats falsy vnode type `""` as a text node, rendering "[object Object]"
// when htm emits shorthand fragments `<>...</>`. Map `""` cleanly to `Fragment`.
const hWithFragment = (
  type: unknown,
  props: Record<string, unknown> | null,
  ...children: unknown[]
) => h((type === "" ? Fragment : type) as Parameters<typeof h>[0], props, ...(children as Parameters<typeof h>[2][]))

export const html = htm.bind(hWithFragment)

export {
  Component,
  Fragment,
  cloneElement,
  createContext,
  createRef,
  h,
  isValidElement,
  render,
  toChildArray,
  htm,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  Signal,
  signal,
  computed,
  effect,
  batch,
  untracked,
  useSignal,
  useComputed,
  useSignalEffect,
}
