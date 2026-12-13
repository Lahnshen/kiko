import htm from "htm"
import { Component, Fragment, createContext, h, render } from "preact"
import { batch, computed, effect, signal, useComputed, useSignal, useSignalEffect } from "@preact/signals"

export const html = htm.bind(h)

export {
  Component,
  Fragment,
  createContext,
  h,
  render,
  htm,
  signal,
  computed,
  effect,
  batch,
  useSignal,
  useComputed,
  useSignalEffect,
}
