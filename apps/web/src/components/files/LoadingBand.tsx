import { Skeleton } from "~/components/ui/skeleton"

const SAMPLE_DOCUMENT = {
  title: "Project brief",
  paragraphs: [
    "This brief covers what we are building, who it is for and how we will know it worked.",
    "The first release focuses on the core flow. Everything else waits until people have used it for a week and told us what is missing.",
    "Open questions are listed at the end, each with an owner and a date.",
  ],
}

/** A file while it loads: the skeleton of a document page, so a preview never shows a bare "Loading…". */
export function LoadingBand() {
  return (
    <div className="min-h-0 flex-1 overflow-hidden px-6 py-5">
      <Skeleton data={null} sample={SAMPLE_DOCUMENT} label="Loading file">
        {(doc) => (
          <div className="mx-auto max-w-[680px]">
            <div className="text-heading font-medium text-primary">{doc.title}</div>
            {doc.paragraphs.map((paragraph) => (
              <p key={paragraph} className="mt-3 mb-0 text-footnote text-primary">
                {paragraph}
              </p>
            ))}
          </div>
        )}
      </Skeleton>
    </div>
  )
}
