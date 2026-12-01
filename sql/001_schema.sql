BEGIN;

CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE public.crm_contacts (
    contact_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    phone_normalized text NOT NULL UNIQUE
        CHECK (phone_normalized COLLATE "C" ~ '^[+][1-9][0-9]{7,14}$'),
    display_name text NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 120),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE public.crm_leads (
    lead_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    contact_id bigint NOT NULL REFERENCES public.crm_contacts (contact_id),
    resource_id text NOT NULL CHECK (resource_id COLLATE "C" ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
    service_key text NOT NULL CHECK (service_key COLLATE "C" ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (contact_id, resource_id, service_key)
);

CREATE TABLE public.booking_sessions (
    session_key text COLLATE "C" PRIMARY KEY
        CHECK (session_key ~ '^[A-Za-z0-9_.:-]{1,128}$'),
    status text NOT NULL DEFAULT 'awaiting_details' CHECK (status IN (
        'awaiting_details', 'awaiting_slot', 'awaiting_alternative_slot', 'confirmed', 'cancelled'
    )),
    version integer NOT NULL DEFAULT 1 CHECK (version > 0),
    name text CHECK (char_length(name) BETWEEN 1 AND 120),
    phone text CHECK (phone COLLATE "C" ~ '^[+][1-9][0-9]{7,14}$'),
    service_key text CHECK (service_key COLLATE "C" ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
    resource_id text CHECK (resource_id COLLATE "C" ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
    duration_minutes integer CHECK (duration_minutes BETWEEN 1 AND 1440),
    requested_starts_at timestamptz,
    booking_id bigint,
    alternatives jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(alternatives) = 'array'),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK (status NOT IN ('awaiting_slot', 'awaiting_alternative_slot', 'confirmed') OR (
        name IS NOT NULL AND phone IS NOT NULL AND service_key IS NOT NULL
        AND resource_id IS NOT NULL AND duration_minutes IS NOT NULL
    )),
    CHECK (status <> 'confirmed' OR booking_id IS NOT NULL),
    CHECK (status IN ('confirmed', 'cancelled') OR booking_id IS NULL),
    CHECK (status = 'awaiting_alternative_slot' OR alternatives = '[]'::jsonb)
);

CREATE TABLE public.bookings (
    booking_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    resource_id text NOT NULL CHECK (resource_id COLLATE "C" ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
    starts_at timestamptz NOT NULL,
    ends_at timestamptz NOT NULL,
    status text NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed', 'cancelled')),
    session_key text COLLATE "C" REFERENCES public.booking_sessions (session_key),
    lead_id bigint REFERENCES public.crm_leads (lead_id),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK (isfinite(starts_at) AND isfinite(ends_at) AND starts_at < ends_at),
    CONSTRAINT bookings_no_overlapping_active_slots EXCLUDE USING gist (
        resource_id WITH =,
        tstzrange(starts_at, ends_at, '[)') WITH &&
    ) WHERE (status <> 'cancelled')
);

ALTER TABLE public.booking_sessions
    ADD FOREIGN KEY (booking_id) REFERENCES public.bookings (booking_id);

CREATE UNIQUE INDEX bookings_one_active_per_session ON public.bookings (session_key)
    WHERE session_key IS NOT NULL AND status <> 'cancelled';

-- The ledger also records rejected events for sessions that have yet to start.
CREATE TABLE public.booking_events (
    session_key text COLLATE "C" NOT NULL,
    event_id text COLLATE "C" NOT NULL,
    result jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (session_key, event_id)
);

CREATE FUNCTION public.booking_find_alternatives(
    p_resource_id text,
    p_after timestamptz,
    p_duration_minutes integer,
    p_limit integer DEFAULT 3,
    p_now timestamptz DEFAULT statement_timestamp()
) RETURNS TABLE (starts_at timestamptz, ends_at timestamptz)
LANGUAGE sql STABLE
SET search_path = pg_catalog, public
AS $function$
    WITH settings AS (
        SELECT INTERVAL '15 minutes' AS grid,
               TIMESTAMPTZ '2000-01-01 00:00:00+00' AS origin,
               make_interval(mins => p_duration_minutes) AS duration,
               greatest(p_after, p_now) + INTERVAL '168 hours' AS deadline
        WHERE isfinite(p_after) AND isfinite(p_now)
          AND p_duration_minutes BETWEEN 1 AND 1440
    ), candidates AS (
        SELECT candidate.start_at, candidate.start_at + settings.duration AS end_at
        FROM settings
        CROSS JOIN LATERAL generate_series(
            greatest(
                date_bin(settings.grid, p_after, settings.origin) + settings.grid,
                date_bin(settings.grid, p_now + settings.grid - INTERVAL '1 microsecond', settings.origin)
            ),
            settings.deadline - settings.duration,
            settings.grid
        ) AS candidate(start_at)
    )
    SELECT candidates.start_at, candidates.end_at
    FROM candidates
    WHERE NOT EXISTS (
        SELECT 1
        FROM public.bookings AS booking
        WHERE booking.resource_id = p_resource_id
          AND booking.status <> 'cancelled'
          AND tstzrange(booking.starts_at, booking.ends_at, '[)')
              && tstzrange(candidates.start_at, candidates.end_at, '[)')
    )
    ORDER BY candidates.start_at
    LIMIT greatest(coalesce(p_limit, 0), 0);
$function$;

CREATE FUNCTION public.booking_apply_event(p_event jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, public
SET timezone = 'UTC'
AS $function$
DECLARE
    c_resource_lock_namespace CONSTANT integer := 1112493899; -- ASCII 'BOOK'.
    v_session_key text := p_event->>'sessionKey';
    v_event_id text := p_event->>'eventId';
    v_action text := p_event->>'action';
    v_session public.booking_sessions%ROWTYPE;
    v_exists boolean;
    v_changed boolean := false;
    v_result jsonb;
    v_snapshot jsonb;
    v_reason text;
    v_name text;
    v_phone text;
    v_service_key text;
    v_resource_id text;
    v_duration numeric;
    v_option_index numeric;
    v_option_version numeric;
    v_start_text text;
    v_now timestamptz;
    v_starts_at timestamptz;
    v_ends_at timestamptz;
    v_contact_id bigint;
    v_lead_id bigint;
    v_conflict_constraint text;
BEGIN
    IF jsonb_typeof(p_event->'sessionKey') IS DISTINCT FROM 'string'
       OR jsonb_typeof(p_event->'eventId') IS DISTINCT FROM 'string'
       OR v_session_key COLLATE "C" !~ '^[A-Za-z0-9_.:-]{1,128}$'
       OR v_event_id COLLATE "C" !~ '^[A-Za-z0-9_.:-]{1,128}$' THEN
        RETURN jsonb_build_object(
            'outcome', 'invalid_action', 'session', NULL, 'reason', 'invalid_event', 'replayed', false
        );
    END IF;

    -- Lock the ID even before a session row exists. The row lock also protects persisted state.
    PERFORM pg_advisory_xact_lock(hashtextextended('booking-session:' || v_session_key, 0));

    SELECT result INTO v_result FROM public.booking_events
    WHERE session_key = v_session_key AND event_id = v_event_id;
    IF FOUND THEN
        RETURN v_result || jsonb_build_object('replayed', true);
    END IF;

    SELECT * INTO v_session FROM public.booking_sessions
    WHERE session_key = v_session_key FOR UPDATE;
    v_exists := FOUND;
    v_now := clock_timestamp();

    IF NOT v_exists AND v_action IS DISTINCT FROM 'start' THEN
        v_reason := 'session_not_started';
    ELSE
        CASE v_action
            WHEN 'start' THEN
                IF NOT v_exists THEN
                    INSERT INTO public.booking_sessions (session_key) VALUES (v_session_key)
                    RETURNING * INTO v_session;
                    v_exists := true;
                ELSIF v_session.status = 'cancelled' THEN
                    v_session.status := 'awaiting_details';
                    v_session.name := NULL;
                    v_session.phone := NULL;
                    v_session.service_key := NULL;
                    v_session.resource_id := NULL;
                    v_session.duration_minutes := NULL;
                    v_session.requested_starts_at := NULL;
                    v_session.booking_id := NULL;
                    v_changed := true;
                END IF;

            WHEN 'details' THEN
                IF v_session.status <> 'awaiting_details' THEN
                    v_reason := 'invalid_transition';
                ELSE
                    v_name := regexp_replace((p_event->>'name') COLLATE "C", '^[[:space:]]+|[[:space:]]+$', '', 'g');
                    v_phone := regexp_replace((p_event->>'phone') COLLATE "C", '[[:space:]().-]', '', 'g');
                    v_service_key := lower(regexp_replace(
                        (p_event->>'serviceKey') COLLATE "C", '^[[:space:]]+|[[:space:]]+$', '', 'g'
                    ));
                    v_resource_id := lower(regexp_replace(
                        (p_event->>'resourceId') COLLATE "C", '^[[:space:]]+|[[:space:]]+$', '', 'g'
                    ));
                    IF jsonb_typeof(p_event->'durationMinutes') = 'number' THEN
                        v_duration := (p_event->>'durationMinutes')::numeric;
                    END IF;
                    IF jsonb_typeof(p_event->'name') IS DISTINCT FROM 'string'
                       OR jsonb_typeof(p_event->'phone') IS DISTINCT FROM 'string'
                       OR jsonb_typeof(p_event->'serviceKey') IS DISTINCT FROM 'string'
                       OR jsonb_typeof(p_event->'resourceId') IS DISTINCT FROM 'string'
                       OR char_length(v_name) NOT BETWEEN 1 AND 120
                       OR v_phone COLLATE "C" !~ '^[+][1-9][0-9]{7,14}$'
                       OR v_service_key COLLATE "C" !~ '^[a-z0-9][a-z0-9_-]{0,63}$'
                       OR v_resource_id COLLATE "C" !~ '^[a-z0-9][a-z0-9_-]{0,63}$'
                       OR v_duration IS NULL OR v_duration <> trunc(v_duration)
                       OR v_duration NOT BETWEEN 1 AND 1440 THEN
                        v_reason := 'invalid_details';
                    ELSE
                        v_session.name := v_name;
                        v_session.phone := v_phone;
                        v_session.service_key := v_service_key;
                        v_session.resource_id := v_resource_id;
                        v_session.duration_minutes := v_duration::integer;
                        v_session.status := 'awaiting_slot';
                        v_changed := true;
                    END IF;
                END IF;

            WHEN 'request_slot' THEN
                IF v_session.status NOT IN ('awaiting_slot', 'awaiting_alternative_slot') THEN
                    v_reason := 'invalid_transition';
                ELSE
                    v_start_text := p_event->>'startsAt';
                    IF jsonb_typeof(p_event->'startsAt') = 'string'
                       AND v_start_text COLLATE "C" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9]([.][0-9]{1,3})?)?(Z|[+-](0[0-9]|1[0-5]):[0-5][0-9])$' THEN
                        BEGIN
                            v_starts_at := v_start_text::timestamptz;
                        EXCEPTION
                            WHEN invalid_datetime_format OR datetime_field_overflow OR invalid_time_zone_displacement_value THEN
                                v_starts_at := NULL;
                        END;
                    END IF;
                    IF v_starts_at IS NULL OR v_starts_at < v_now THEN
                        v_reason := 'invalid_start_time';
                    END IF;
                END IF;

            WHEN 'select_alternative' THEN
                IF jsonb_typeof(p_event->'version') = 'number' THEN
                    v_option_version := (p_event->>'version')::numeric;
                END IF;
                IF jsonb_typeof(p_event->'optionIndex') = 'number' THEN
                    v_option_index := (p_event->>'optionIndex')::numeric;
                END IF;
                IF v_session.status <> 'awaiting_alternative_slot'
                   OR v_option_version IS DISTINCT FROM v_session.version::numeric
                   OR v_option_index IS NULL OR v_option_index <> trunc(v_option_index)
                   OR v_option_index < 0 OR v_option_index >= jsonb_array_length(v_session.alternatives) THEN
                    v_reason := 'stale_alternative';
                ELSE
                    v_starts_at := (v_session.alternatives->(v_option_index::integer)->>'startsAt')::timestamptz;
                    IF v_starts_at < v_now THEN
                        v_reason := 'expired_alternative';
                    END IF;
                END IF;

            WHEN 'cancel' THEN
                IF v_session.status <> 'cancelled' THEN
                    IF v_session.booking_id IS NOT NULL THEN
                        PERFORM pg_advisory_xact_lock(c_resource_lock_namespace, hashtext(v_session.resource_id));
                        UPDATE public.bookings SET status = 'cancelled'
                        WHERE booking_id = v_session.booking_id AND session_key = v_session_key;
                    END IF;
                    v_session.status := 'cancelled';
                    v_session.alternatives := '[]'::jsonb;
                    v_changed := true;
                END IF;

            ELSE
                v_reason := 'unsupported_action';
        END CASE;
    END IF;

    IF v_reason IS NULL AND v_action IN ('request_slot', 'select_alternative') THEN
        -- Serialize workflow writes for this resource before the GiST exclusion check.
        PERFORM pg_advisory_xact_lock(c_resource_lock_namespace, hashtext(v_session.resource_id));
        IF v_starts_at < clock_timestamp() THEN
            v_reason := CASE WHEN v_action = 'select_alternative' THEN 'expired_alternative'
                             ELSE 'invalid_start_time' END;
        END IF;
    END IF;

    IF v_reason IS NULL AND v_action IN ('request_slot', 'select_alternative') THEN
        v_ends_at := v_starts_at + make_interval(mins => v_session.duration_minutes);

        INSERT INTO public.crm_contacts (phone_normalized, display_name)
        VALUES (v_session.phone, v_session.name)
        ON CONFLICT (phone_normalized) DO UPDATE SET
            display_name = excluded.display_name, updated_at = clock_timestamp()
        RETURNING contact_id INTO v_contact_id;

        INSERT INTO public.crm_leads (contact_id, resource_id, service_key)
        VALUES (v_contact_id, v_session.resource_id, v_session.service_key)
        ON CONFLICT (contact_id, resource_id, service_key) DO UPDATE SET updated_at = clock_timestamp()
        RETURNING lead_id INTO v_lead_id;

        v_session.requested_starts_at := v_starts_at;
        BEGIN
            INSERT INTO public.bookings (resource_id, starts_at, ends_at, session_key, lead_id)
            VALUES (v_session.resource_id, v_starts_at, v_ends_at, v_session_key, v_lead_id)
            RETURNING booking_id INTO v_session.booking_id;
            v_session.status := 'confirmed';
            v_session.alternatives := '[]'::jsonb;
        EXCEPTION WHEN exclusion_violation THEN
            GET STACKED DIAGNOSTICS v_conflict_constraint = CONSTRAINT_NAME;
            IF v_conflict_constraint IS DISTINCT FROM 'bookings_no_overlapping_active_slots' THEN
                RAISE;
            END IF;
            -- PostgreSQL rolls back only the failed insert in this block (SQLSTATE 23P01).
            v_session.booking_id := NULL;
            v_session.status := 'awaiting_alternative_slot';
            SELECT coalesce(jsonb_agg(
                jsonb_build_object('startsAt', slot.starts_at, 'endsAt', slot.ends_at) ORDER BY slot.starts_at
            ), '[]'::jsonb)
            INTO v_session.alternatives
            FROM public.booking_find_alternatives(
                v_session.resource_id, v_starts_at, v_session.duration_minutes, 3, clock_timestamp()
            ) AS slot;
        END;
        v_changed := true;
    END IF;

    IF v_changed THEN
        UPDATE public.booking_sessions SET
            status = v_session.status,
            version = v_session.version + 1,
            name = v_session.name,
            phone = v_session.phone,
            service_key = v_session.service_key,
            resource_id = v_session.resource_id,
            duration_minutes = v_session.duration_minutes,
            requested_starts_at = v_session.requested_starts_at,
            booking_id = v_session.booking_id,
            alternatives = v_session.alternatives,
            updated_at = clock_timestamp()
        WHERE session_key = v_session_key
        RETURNING * INTO v_session;
    END IF;

    IF v_exists THEN
        v_snapshot := jsonb_build_object(
            'status', v_session.status, 'version', v_session.version, 'name', v_session.name,
            'phone', v_session.phone, 'serviceKey', v_session.service_key, 'resourceId', v_session.resource_id,
            'durationMinutes', v_session.duration_minutes, 'requestedStartsAt', v_session.requested_starts_at,
            'bookingId', v_session.booking_id::text, 'alternatives', v_session.alternatives
        );
    END IF;

    v_result := jsonb_build_object(
        'outcome', CASE WHEN v_reason IS NULL THEN v_session.status ELSE 'invalid_action' END,
        'session', v_snapshot,
        'replayed', false
    );
    IF v_reason IS NOT NULL THEN
        v_result := v_result || jsonb_build_object('reason', v_reason);
    END IF;

    INSERT INTO public.booking_events (session_key, event_id, result)
    VALUES (v_session_key, v_event_id, v_result);
    RETURN v_result;
END;
$function$;

COMMIT;
