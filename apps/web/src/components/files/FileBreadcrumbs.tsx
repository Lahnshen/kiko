import { ArrowLeft01Icon, ArrowRight01Icon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import { useState } from "react"
import { PierreEntryIcon } from "~/components/chat/PierreEntryIcon"
import {
  Menu,
  MenuGroup,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "~/components/ui/menu"
import { TooltipLabel } from "~/components/ui/tooltip"
import { cn } from "~/lib/utils"
import {
  breadcrumbPathOf,
  type FileBreadcrumb,
  type FileBreadcrumbEntry,
  fileBreadcrumbChildren,
  fileBreadcrumbParent,
  fileBreadcrumbs,
} from "./filePath"

export interface FileBreadcrumbsProps {
  readonly rootLabel: string
  readonly relativePath: string
  readonly trail: string
  readonly entries: ReadonlyArray<FileBreadcrumbEntry>
  readonly onNavigateFolder: (relativePath: string) => void
  readonly onOpenFile: (relativePath: string) => void
}

function pathLabel(path: string, rootLabel: string): string {
  return path.slice(path.lastIndexOf("/") + 1) || rootLabel
}

function BreadcrumbLabel(props: {
  readonly current?: boolean
  readonly label: string
  readonly pathLabel: string
}) {
  return (
    <TooltipLabel
      label={<span className="font-mono text-2xs">{props.pathLabel}</span>}
      render={
        <span
          className={cn(
            "block max-w-40 truncate rounded-sm px-0.5 text-caption",
            props.current ? "font-medium text-primary" : "text-secondary",
          )}
        >
          {props.label}
        </span>
      }
    />
  )
}

function BreadcrumbMenuContent(props: {
  readonly currentFilePath: string
  readonly directoryPath: string
  readonly entries: ReadonlyArray<FileBreadcrumbEntry>
  readonly onDirectoryChange: (path: string) => void
  readonly onOpenChange: (open: boolean) => void
  readonly onOpenFile: (path: string) => void
  readonly rootLabel: string
  readonly rootPath: string
}) {
  const children = fileBreadcrumbChildren(props.entries, props.directoryPath)
  const parentPath = fileBreadcrumbParent(props.directoryPath)
  const canGoBack =
    props.directoryPath !== props.rootPath &&
    parentPath !== null &&
    (props.rootPath === "" ||
      parentPath === props.rootPath ||
      parentPath.startsWith(`${props.rootPath}/`))

  return (
    <MenuPopup
      align="start"
      side="bottom"
      onKeyDown={(event) => {
        if (event.key !== "ArrowLeft" || !canGoBack || parentPath === null) return
        event.preventDefault()
        event.stopPropagation()
        props.onDirectoryChange(parentPath)
      }}
    >
      {canGoBack && parentPath !== null ? (
        <>
          <MenuItem closeOnClick={false} onClick={() => props.onDirectoryChange(parentPath)}>
            <AppIcon icon={ArrowLeft01Icon} className="size-3.5 shrink-0" />
            <span className="truncate">Back to {pathLabel(parentPath, props.rootLabel)}</span>
          </MenuItem>
          <MenuSeparator />
        </>
      ) : null}
      <MenuGroup key={props.directoryPath}>
        {children.length === 0 ? (
          <MenuItem disabled>This folder is empty.</MenuItem>
        ) : (
          <MenuRadioGroup
            value={props.currentFilePath}
            onValueChange={(path) => {
              if (typeof path !== "string") return
              props.onOpenChange(false)
              props.onOpenFile(path)
            }}
          >
            {children.map((entry) => {
              const isCurrentFile = entry.kind === "file" && entry.path === props.currentFilePath
              const row = (
                <>
                  <PierreEntryIcon pathValue={entry.path} kind={entry.kind} className="size-3.5" />
                  <span className="min-w-0 flex-1 truncate">{entry.label}</span>
                </>
              )
              return entry.kind === "directory" ? (
                <MenuItem
                  key={entry.path}
                  closeOnClick={false}
                  onClick={() => props.onDirectoryChange(entry.path)}
                >
                  {row}
                  <AppIcon icon={ArrowRight01Icon} className="ms-auto size-3.5 shrink-0 text-secondary" />
                </MenuItem>
              ) : (
                <MenuRadioItem
                  key={entry.path}
                  value={entry.path}
                  closeOnClick
                  aria-current={isCurrentFile ? "page" : undefined}
                  className={cn(
                    "flex w-full cursor-pointer select-none items-center gap-2 rounded px-2.5 py-1.5 text-body font-control text-primary outline-none data-highlighted:bg-fill-ghost-selected",
                    isCurrentFile && "font-medium",
                  )}
                >
                  <span className="flex min-w-0 flex-1 items-center gap-2">{row}</span>
                </MenuRadioItem>
              )
            })}
          </MenuRadioGroup>
        )}
      </MenuGroup>
    </MenuPopup>
  )
}

function FolderContentsMenu(props: FileBreadcrumbsProps & { readonly crumb: FileBreadcrumb }) {
  const [open, setOpen] = useState(false)
  const [directoryPath, setDirectoryPath] = useState(props.crumb.path)
  const [shownFor, setShownFor] = useState({
    crumbPath: props.crumb.path,
    relativePath: props.relativePath,
  })
  if (shownFor.crumbPath !== props.crumb.path || shownFor.relativePath !== props.relativePath) {
    setShownFor({ crumbPath: props.crumb.path, relativePath: props.relativePath })
    setOpen(false)
    setDirectoryPath(props.crumb.path)
  }

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen)
    if (nextOpen) setDirectoryPath(props.crumb.path)
  }

  return (
    <Menu open={open} onOpenChange={handleOpenChange}>
      <MenuTrigger
        render={
          <button
            type="button"
            aria-label={`Browse ${props.crumb.label}`}
            className="relative mx-0.5 flex h-5 w-4 shrink-0 cursor-pointer items-center justify-center rounded-sm text-secondary/70 outline-none pointer-coarse:after:absolute pointer-coarse:after:-inset-3 hover:bg-fill-ghost-hover hover:text-primary focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-fill-accent data-popup-open:bg-fill-ghost-hover data-popup-open:text-primary"
          />
        }
      >
        <AppIcon icon={ArrowRight01Icon} className="size-3.5" />
      </MenuTrigger>
      {open ? (
        <BreadcrumbMenuContent
          currentFilePath={breadcrumbPathOf(props.relativePath)}
          directoryPath={directoryPath}
          entries={props.entries}
          onDirectoryChange={setDirectoryPath}
          onOpenChange={handleOpenChange}
          onOpenFile={props.onOpenFile}
          rootLabel={props.rootLabel}
          rootPath={props.crumb.path}
        />
      ) : null}
    </Menu>
  )
}

function FolderBreadcrumb(props: {
  readonly crumb: FileBreadcrumb
  readonly descendant: boolean
  readonly onNavigate: (path: string) => void
  readonly rootLabel: string
}) {
  return (
    <TooltipLabel
      label={
        props.crumb.path ? (
          <span className="font-mono text-2xs">{props.crumb.path}</span>
        ) : (
          props.rootLabel
        )
      }
      render={
        <button
          type="button"
          onClick={() => props.onNavigate(props.crumb.path)}
          className={cn(
            "relative block max-w-40 cursor-pointer rounded-sm px-0.5 text-left text-caption outline-none pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-3 hover:bg-fill-ghost-hover hover:text-primary focus-visible:shadow-focus",
            props.descendant ? "text-secondary/70" : "text-secondary",
          )}
        >
          <span className="block truncate">{props.crumb.label}</span>
        </button>
      }
    />
  )
}

export function FileBreadcrumbs(props: FileBreadcrumbsProps) {
  const breadcrumbs = fileBreadcrumbs(props.rootLabel, props.trail)
  const currentPath = breadcrumbPathOf(props.relativePath)
  const currentIndex = breadcrumbs.findIndex((crumb) => crumb.path === currentPath)

  return (
    <nav aria-label="File path" className="flex h-full min-w-0 items-center">
      <ol className="flex items-center">
        {breadcrumbs.map((crumb, index) => {
          const current = index === currentIndex
          return (
            <li
              key={crumb.path || "root"}
              className="flex min-w-0 shrink-0 items-center"
              data-file-crumb=""
              data-current-file-crumb={current ? "true" : "false"}
            >
              {current ? (
                <span aria-current="page">
                  <BreadcrumbLabel
                    current
                    label={crumb.label}
                    pathLabel={crumb.path || props.rootLabel}
                  />
                </span>
              ) : (
                <FolderBreadcrumb
                  crumb={crumb}
                  descendant={index > currentIndex}
                  onNavigate={props.onNavigateFolder}
                  rootLabel={props.rootLabel}
                />
              )}
              {index === breadcrumbs.length - 1 ? null : (
                <FolderContentsMenu {...props} crumb={crumb} />
              )}
            </li>
          )
        })}
      </ol>
    </nav>
  )
}
