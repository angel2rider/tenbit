export function MovieCardSkeleton() {
  return (
    <div className="space-y-3">
      <div className="skeleton aspect-[2/3] rounded-2xl" />
      <div className="space-y-2 px-0.5">
        <div className="skeleton h-4 w-3/4 rounded-lg" />
        <div className="skeleton h-3 w-1/2 rounded-lg" />
      </div>
    </div>
  );
}

export function FeaturedFilmSkeleton() {
  return (
    <div className="h-[64vh] sm:h-[70vh] min-h-[500px] max-h-[720px] relative" style={{ backgroundColor: 'rgba(240, 237, 232, 0.02)' }}>
      <div className="skeleton absolute inset-0 rounded-none" style={{ background: 'rgba(240, 237, 232, 0.02)' }} />
      <div className="absolute bottom-0 left-0 right-0 pb-20 sm:pb-28 max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
        <div className="space-y-5 max-w-2xl">
          <div className="skeleton h-4 w-24 rounded-lg" />
          <div className="skeleton h-16 sm:h-20 w-4/5 rounded-2xl" />
          <div className="skeleton h-4 w-1/3 rounded-lg" />
          <div className="skeleton h-4 w-full rounded-lg" />
          <div className="skeleton h-4 w-2/3 rounded-lg" />
          <div className="flex gap-4 pt-3">
            <div className="skeleton h-14 w-40 rounded-2xl" />
            <div className="skeleton h-14 w-44 rounded-2xl" />
          </div>
        </div>
      </div>
    </div>
  );
}
